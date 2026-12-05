import { describe, it, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { markdown } from '@codemirror/lang-markdown';
import { GFM } from '@lezer/markdown';
import { getListDecorations } from '../../../src/webview/decorations/lists';

function createState(doc: string, cursorPos?: number, headPos?: number): EditorState {
  return EditorState.create({
    doc,
    extensions: [markdown({ extensions: [GFM] })],
    selection: cursorPos !== undefined
      ? { anchor: cursorPos, head: headPos ?? cursorPos }
      : undefined,
  });
}

interface DecoInfo {
  from: number;
  to: number;
  isReplace: boolean;
  class: string;
  widgetType: string;
}

function widgetReplacements(infos: DecoInfo[], widgetType: string): DecoInfo[] {
  return infos.filter((d) => d.isReplace && d.widgetType === widgetType);
}

function widgetReplacementsAt(
  infos: DecoInfo[],
  widgetType: string,
  from: number,
  to: number
): DecoInfo[] {
  return widgetReplacements(infos, widgetType).filter(
    (d) => d.from === from && d.to === to
  );
}

function getDecorationInfo(state: EditorState): DecoInfo[] {
  const decorations = getListDecorations(state);
  const infos: DecoInfo[] = [];
  const iter = decorations.iter();
  while (iter.value) {
    const spec = iter.value.spec;
    const isReplace = !!spec.widget;
    infos.push({
      from: iter.from,
      to: iter.to,
      isReplace,
      class: spec.class || '',
      // Use constructor name to identify widget type without calling toDOM
      widgetType: spec.widget?.constructor?.name || '',
    });
    iter.next();
  }
  return infos;
}

describe('list decorations', () => {
  describe('bullet lists', () => {
    it('should replace - and its trailing space with a bullet widget when cursor is on another line', () => {
      const state = createState('- item one\n- item two', 15); // cursor on "item two"
      const infos = getDecorationInfo(state);

      // First marker + trailing space (pos 0-2) replaced with a bullet widget
      const bulletReplace = widgetReplacementsAt(infos, 'BulletWidget', 0, 2);
      expect(bulletReplace.length).toBe(1);
    });

    it('should NOT replace - when cursor is in the marker zone', () => {
      const state = createState('- item one\n- item two', 1); // cursor inside "- "
      const infos = getDecorationInfo(state);

      // First bullet should NOT be a replace widget
      const bulletReplace = infos.filter(
        (d) => d.isReplace && d.widgetType === 'BulletWidget' && d.from === 0
      );
      expect(bulletReplace.length).toBe(0);
    });

    it('should keep the bullet rendered when cursor is in the item text', () => {
      const state = createState('- item one\n- item two', 5); // cursor on "item one"
      const infos = getDecorationInfo(state);

      const bulletReplace = widgetReplacementsAt(infos, 'BulletWidget', 0, 2);
      expect(bulletReplace.length).toBe(1);
    });

    it('should replace * with a bullet widget', () => {
      const state = createState('* item one\nother', 13);
      const infos = getDecorationInfo(state);

      const bulletReplace = widgetReplacementsAt(infos, 'BulletWidget', 0, 2);
      expect(bulletReplace.length).toBe(1);
    });

    it('should replace + with a bullet widget', () => {
      const state = createState('+ item one\nother', 13);
      const infos = getDecorationInfo(state);

      const bulletReplace = widgetReplacementsAt(infos, 'BulletWidget', 0, 2);
      expect(bulletReplace.length).toBe(1);
    });
  });

  describe('nesting', () => {
    it('replaces nested leading whitespace with an indent spacer widget', () => {
      // "- a\n" is 0-3, line 2 starts at 4: "  - b" with marker at 6
      const state = createState('- a\n  - b\nother', 12);
      const infos = getDecorationInfo(state);

      const spacer = widgetReplacementsAt(infos, 'IndentSpacerWidget', 4, 6);
      expect(spacer.length).toBe(1);
    });

    it('does NOT add an indent spacer when cursor is in the marker zone', () => {
      const state = createState('- a\n  - b\nother', 5); // cursor in nested leading whitespace
      const infos = getDecorationInfo(state);

      // The nested line's spacer is suppressed; line 1's bullet stays rendered
      expect(widgetReplacementsAt(infos, 'IndentSpacerWidget', 4, 6)).toHaveLength(0);
    });

    it('adds a hanging-indent line decoration to every list line', () => {
      const state = createState('- a\n  - b\nother', 12);
      const infos = getDecorationInfo(state);

      const lineDecos = infos.filter((d) => d.class.includes('cm-md-list-line'));
      expect(lineDecos).toHaveLength(2);
      expect(lineDecos.map((d) => [d.from, d.to])).toEqual([[0, 0], [4, 4]]);
    });

    it('keeps the hanging-indent line decoration when cursor is on the line', () => {
      const state = createState('- a\n  - b\nother', 2);
      const infos = getDecorationInfo(state);

      const lineDecos = infos.filter((d) => d.class.includes('cm-md-list-line'));
      expect(lineDecos).toHaveLength(2);
    });

    it('bullet widgets at different depths are not equal (different glyphs)', () => {
      const state = createState('- a\n  - b\nother', 12);
      const decorations = getListDecorations(state);
      const widgets: any[] = [];
      const iter = decorations.iter();
      while (iter.value) {
        const w = iter.value.spec.widget;
        if (w && w.constructor?.name === 'BulletWidget') widgets.push(w);
        iter.next();
      }
      expect(widgets).toHaveLength(2);
      expect(widgets[0].eq(widgets[1])).toBe(false);
    });

    it('adds an indent spacer for nested task items even with cursor in the task text', () => {
      const state = createState('- parent\n  - [ ] nested task\nother line', 20);
      const infos = getDecorationInfo(state);

      // Nested line starts at 9, marker at 11
      const spacer = widgetReplacementsAt(infos, 'IndentSpacerWidget', 9, 11);
      expect(spacer.length).toBe(1);
    });
  });

  describe('checkboxes', () => {
    it('keeps the bullet of an item that only looks like a task (a link labelled x)', () => {
      const doc = '- [x](https://x.test) is a link\nother line';
      const infos = getDecorationInfo(createState(doc, doc.length));
      expect(widgetReplacements(infos, 'HiddenListMarkerWidget')).toHaveLength(0);
      expect(widgetReplacementsAt(infos, 'BulletWidget', 0, 2)).toHaveLength(1);
    });

    it('keeps the bullet of "- [ ]" with nothing after it, which is not a task', () => {
      const doc = '- [ ]\n\nother line';
      const infos = getDecorationInfo(createState(doc, doc.length));
      expect(widgetReplacements(infos, 'CheckboxWidget')).toHaveLength(0);
      expect(widgetReplacementsAt(infos, 'BulletWidget', 0, 2)).toHaveLength(1);
    });

    it('hides the marker of a task whose checkbox is followed by a tab', () => {
      const doc = '- [x]\tdone\nother line';
      const infos = getDecorationInfo(createState(doc, doc.length));
      expect(widgetReplacementsAt(infos, 'HiddenListMarkerWidget', 0, 1)).toHaveLength(1);
      expect(widgetReplacements(infos, 'CheckboxWidget')).toHaveLength(1);
    });

    it('should hide the list marker and not show a bullet widget before a checkbox', () => {
      const state = createState('- [ ] todo item\nother line', 20);
      const infos = getDecorationInfo(state);

      const hiddenListMarker = widgetReplacementsAt(infos, 'HiddenListMarkerWidget', 0, 1);
      const bullet = widgetReplacements(infos, 'BulletWidget');
      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(hiddenListMarker.length).toBe(1);
      expect(bullet.length).toBe(0);
      expect(checkbox.length).toBe(1);
    });

    it('should hide the nested list marker before a nested checkbox', () => {
      const state = createState('- parent\n  - [ ] nested task\nother line', 32);
      const infos = getDecorationInfo(state);

      const hiddenNestedMarker = widgetReplacementsAt(infos, 'HiddenListMarkerWidget', 11, 12);
      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(hiddenNestedMarker.length).toBe(1);
      expect(checkbox.length).toBe(1);
    });

    it('should reveal raw task list syntax when cursor is on the space before the checkbox', () => {
      const state = createState('- [ ] todo item\nother line', 1);
      const infos = getDecorationInfo(state);

      const hiddenListMarker = widgetReplacements(infos, 'HiddenListMarkerWidget');
      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(hiddenListMarker.length).toBe(0);
      expect(checkbox.length).toBe(0);
    });

    it('should reveal raw task list syntax when cursor is on the space after the checkbox', () => {
      const state = createState('- [ ] todo item\nother line', 6);
      const infos = getDecorationInfo(state);

      const hiddenListMarker = widgetReplacements(infos, 'HiddenListMarkerWidget');
      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(hiddenListMarker.length).toBe(0);
      expect(checkbox.length).toBe(0);
    });

    it('should keep the checkbox widget when cursor is in task text on the same line', () => {
      const state = createState('- [ ] todo item\nother line', 9);
      const infos = getDecorationInfo(state);

      const hiddenListMarker = widgetReplacements(infos, 'HiddenListMarkerWidget');
      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(hiddenListMarker.length).toBe(1);
      expect(checkbox.length).toBe(1);
    });

    it('should reveal raw task list syntax when a selection touches the checkbox edit zone', () => {
      const state = createState('- [ ] todo item\nother line', 1, 6);
      const infos = getDecorationInfo(state);

      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(checkbox.length).toBe(0);
    });

    it('should replace [ ] with unchecked checkbox widget when cursor is away', () => {
      const state = createState('- [ ] todo item\nother line', 20);
      const infos = getDecorationInfo(state);

      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(checkbox.length).toBe(1);
    });

    it('should replace [x] with checked checkbox widget when cursor is away', () => {
      const state = createState('- [x] done item\nother line', 20);
      const infos = getDecorationInfo(state);

      const checkbox = widgetReplacements(infos, 'CheckboxWidget');
      expect(checkbox.length).toBe(1);
    });

    it('should keep checkbox widget when cursor is elsewhere on the same line', () => {
      const state = createState('- [ ] todo item', 12);
      const infos = getDecorationInfo(state);

      const checkboxReplace = widgetReplacements(infos, 'CheckboxWidget');
      expect(checkboxReplace.length).toBe(1);
    });
  });

  describe('ordered lists', () => {
    it('should style numbered list markers', () => {
      const state = createState('1. first\n2. second', 0);
      const infos = getDecorationInfo(state);

      const ordered = infos.filter((d) => d.class.includes('ordered'));
      expect(ordered.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('widget identity (eq)', () => {
    function firstWidget(state: EditorState, widgetType: string): any {
      const decorations = getListDecorations(state);
      const iter = decorations.iter();
      while (iter.value) {
        const widget = iter.value.spec.widget;
        if (widget && widget.constructor?.name === widgetType) return widget;
        iter.next();
      }
      return null;
    }

    it('BulletWidget instances compare equal so CodeMirror reuses the DOM', () => {
      // Two builds of the same doc (cursor elsewhere) must yield equal bullet
      // widgets; otherwise the bullet re-renders on every selection change.
      const w1 = firstWidget(createState('- one\n- two', 8), 'BulletWidget');
      const w2 = firstWidget(createState('- one\n- two', 9), 'BulletWidget');
      expect(w1).toBeTruthy();
      expect(w2).toBeTruthy();
      expect(w1.eq(w2)).toBe(true);
    });

    it('HiddenListMarkerWidget instances compare equal', () => {
      const w1 = firstWidget(createState('- [ ] task\nother', 14), 'HiddenListMarkerWidget');
      const w2 = firstWidget(createState('- [ ] task\nother', 15), 'HiddenListMarkerWidget');
      expect(w1).toBeTruthy();
      expect(w2).toBeTruthy();
      expect(w1.eq(w2)).toBe(true);
    });
  });
});

describe('selection-based reveal', () => {
  it('reveals bullets on every line a multi-line selection covers', () => {
    const state = createState('- alpha\n- beta\ntext', 2, 17);
    const infos = getDecorationInfo(state);
    expect(widgetReplacements(infos, 'BulletWidget')).toHaveLength(0);
  });

  it('treats reversed selections identically to forward ones', () => {
    const fwd = createState('- alpha\n- beta\ntext', 2, 17);
    const rev = createState('- alpha\n- beta\ntext', 17, 2);
    expect(getDecorationInfo(rev)).toEqual(getDecorationInfo(fwd));
  });

  it('reveals task syntax when a selection ends exactly at the edit zone boundary', () => {
    const state = createState('- [ ] todo item\nother line', 0, 1);
    const infos = getDecorationInfo(state);
    expect(widgetReplacements(infos, 'CheckboxWidget')).toHaveLength(0);
  });

  it('keeps the checkbox when a selection in the task text stays clear of the zone', () => {
    const state = createState('- [ ] todo item\nother line', 7, 12);
    const infos = getDecorationInfo(state);
    expect(widgetReplacements(infos, 'CheckboxWidget')).toHaveLength(1);
  });
});
