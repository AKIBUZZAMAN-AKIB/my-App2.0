import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { addWidget, defaultHomeLayout, fitSize, HOME_DEFAULTS_REV, HOME_WIDGET_TYPES, migrateHomeLayout, moveWidget, parseHomeLayout, replaceWidgets, updateWidget } from '../bridge/home-layout';

describe('home layout model', () => {
  it('falls back to the default layout for missing or broken data', () => {
    expect(parseHomeLayout(null).widgets.length).toBeGreaterThan(3);
    expect(parseHomeLayout('{oops').updatedBy).toBe('default');
  });

  it('drops unknown widgets and fixes sizes when parsing', () => {
    const layout = parseHomeLayout(JSON.stringify({ widgets: [{ id: 'a', type: 'battery', size: 'l' }, { id: 'b', type: 'ghost' }] }));
    expect(layout.widgets).toEqual([{ id: 'a', type: 'battery', size: 's', config: {} }]);
  });

  it('maps long size names and keeps allowed sizes', () => {
    expect(fitSize('clock', 'large')).toBe('l');
    expect(fitSize('agent', 's')).toBe('m');
  });

  it('adds at a position, merges config and moves', () => {
    let layout = defaultHomeLayout(1);
    const added = addWidget(layout, { type: 'notes', config: { text: 'hi' }, position: 1 }, 2);
    expect(added.layout.widgets[1].id).toBe(added.widget.id);
    layout = updateWidget(added.layout, { id: added.widget.id, config: { items: ['x'] } }, 3).layout;
    expect(layout.widgets[1].config).toEqual({ text: 'hi', items: ['x'] });
    layout = moveWidget(layout, added.widget.id, 0, 4).layout;
    expect(layout.widgets[0].id).toBe(added.widget.id);
  });

  it('defaults to the agent command centre with no top clock or placeholder notes', () => {
    const layout = defaultHomeLayout(1);
    expect(layout.defaultsRev).toBe(HOME_DEFAULTS_REV);
    expect(layout.widgets.map((w) => `${w.type}:${w.size}`)).toEqual([
      'agent:l', 'calendar:m', 'weather:s', 'battery:s', 'alarms:s', 'stopwatch:s', 'apps:m',
    ]);
    expect(layout.widgets.some((w) => w.type === 'clock' || w.type === 'notes')).toBe(false);
  });

  it('migration removes only the old default clock-main, once', () => {
    const saved = JSON.stringify({
      version: 2, updatedAt: 5, updatedBy: 'user',
      widgets: [
        { id: 'clock-main', type: 'clock', size: 'm', config: {} },
        { id: 'clock-london', type: 'clock', size: 's', config: { timezone: 'Europe/London', label: 'London' } },
        { id: 'agent-main', type: 'agent', size: 'm', config: {} },
      ],
    });
    const migrated = parseHomeLayout(saved, 9);
    expect(migrated.widgets.map((w) => w.id)).toEqual(['clock-london', 'agent-main']);
    expect(migrated.defaultsRev).toBe(HOME_DEFAULTS_REV);
    // Re-adding a clock afterwards (even reusing the id) is respected.
    const readded = parseHomeLayout(JSON.stringify({
      ...migrated,
      widgets: [{ id: 'clock-main', type: 'clock', size: 's', config: {} }, ...migrated.widgets],
    }), 10);
    expect(readded.widgets[0].id).toBe('clock-main');
    expect(migrateHomeLayout(readded)).toBe(readded);
  });

  it('home.html mirrors the catalogue, defaults and migration', () => {
    const html = readFileSync(resolve(__dirname, '../www/home.html'), 'utf8');
    for (const type of Object.keys(HOME_WIDGET_TYPES)) expect(html).toContain(`${type}: { label:`);
    expect(html).toContain(`const DEFAULTS_REV = ${HOME_DEFAULTS_REV};`);
    expect(html).not.toContain("w('clock-main'");
    expect(html).not.toContain('Long-press Home to edit widgets');
    expect(html).toContain("x.id === 'clock-main' && x.type === 'clock'");
    for (const id of defaultHomeLayout(1).widgets.map((w) => w.id)) expect(html).toContain(`'${id}'`);
  });

  it('gives duplicate ids a fresh id on replace', () => {
    const layout = replaceWidgets(defaultHomeLayout(1), [{ id: 'x', type: 'clock' }, { id: 'x', type: 'clock' }], 2);
    expect(new Set(layout.widgets.map((w) => w.id)).size).toBe(2);
  });
});
