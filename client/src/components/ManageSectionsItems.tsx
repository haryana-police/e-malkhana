import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import type { CategoryFieldDef, CategoryOfItem, ItemType, RackItem } from '../types';

function slugKey(s: string): string {
  return s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
}

interface Props {
  racks: RackItem[];
  onRacksChange: (next: RackItem[]) => void;
  embedded?: boolean;
}

const byOrder = (a: RackItem, b: RackItem) =>
  (a.sortOrder ?? 0) - (b.sortOrder ?? 0) ||
  a.letter.length - b.letter.length ||
  a.letter.localeCompare(b.letter);

const byItemOrder = (a: ItemType, b: ItemType) =>
  (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id - b.id;

export function ManageSectionsItems({ racks, onRacksChange, embedded = false }: Props) {
  const [sections, setSections] = useState<RackItem[]>(() => (racks || []).slice().sort(byOrder));
  const [selectedLetter, setSelectedLetter] = useState<string>(() => racks?.[0]?.letter || 'A');
  const [items, setItems] = useState<ItemType[]>([]);
  const [loadingItems, setLoadingItems] = useState(false);

  const [newSecName, setNewSecName] = useState('');
  const [editingSec, setEditingSec] = useState<string | null>(null);
  const [editSecVal, setEditSecVal] = useState('');

  const [newItemName, setNewItemName] = useState('');
  const [addingChip, setAddingChip] = useState(false);

  // Registration Form Fields (DB-backed via item_categories matched to sectionLetter)
  const [cats, setCats] = useState<CategoryOfItem[]>([]);
  const [loadingCats, setLoadingCats] = useState(false);
  const [newFieldLabel, setNewFieldLabel] = useState('');
  const [newFieldType, setNewFieldType] = useState<'text' | 'number' | 'select' | 'date' | 'time'>('text');
  const [newFieldReq, setNewFieldReq] = useState(false);

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);

  // Load all item categories (for Form Fields) once on mount.
  useEffect(() => {
    let alive = true;
    setLoadingCats(true);
    api.itemCategories()
      .then(rows => { if (alive) setCats(rows || []); })
      .catch(() => { if (alive) setCats([]); })
      .finally(() => { if (alive) setLoadingCats(false); });
    return () => { alive = false; };
  }, []);

  // Load all sections (including counts & sort order) on mount.
  useEffect(() => {
    let alive = true;
    api.sections('all')
      .then(rows => {
        if (!alive) return;
        const sorted = rows.slice().sort(byOrder);
        setSections(sorted);
        if (sorted.length && !sorted.some(r => r.letter === selectedLetter)) {
          setSelectedLetter(sorted[0].letter);
        }
      })
      .catch(() => { /* keep initial racks prop */ });
    return () => { alive = false; };
  }, []);

  // Load item types for the selected section.
  useEffect(() => {
    if (!selectedLetter) return;
    let alive = true;
    setLoadingItems(true);
    api.itemTypes(selectedLetter)
      .then(rows => {
        if (!alive) return;
        setItems(rows.slice().sort(byItemOrder));
      })
      .catch(() => { if (alive) setItems([]); })
      .finally(() => { if (alive) setLoadingItems(false); });
    return () => { alive = false; };
  }, [selectedLetter]);

  const currentSec = useMemo(
    () => sections.find(s => s.letter === selectedLetter) || null,
    [sections, selectedLetter]
  );

  // Match the active section's category for Registration Form Fields.
  const currentCat = useMemo(
    () => cats.find(c => (c.sectionLetter || '').toUpperCase() === (selectedLetter || '').toUpperCase()) || null,
    [cats, selectedLetter]
  );
  const currentFields: CategoryFieldDef[] = currentCat?.fields || [];

  async function saveCategoryFields(nextFields: CategoryFieldDef[], successText: string) {
    if (!currentSec) return;
    setBusy(true); setMsg(null);
    try {
      const catId = currentCat?.id || slugKey(currentSec.name) || currentSec.letter.toLowerCase();
      await api.upsertItemCategory(
        currentCat
          ? { id: catId, fields: nextFields }
          : { id: catId, label: currentSec.name, sectionLetter: currentSec.letter, fields: nextFields }
      );
      const fresh = await api.itemCategories();
      setCats(fresh || []);
      setMsg({ kind: 'ok', text: successText });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function handleAddField() {
    const label = newFieldLabel.trim();
    if (!label || !currentSec) return;
    const key = slugKey(label) || `field_${Date.now()}`;
    if (currentFields.some(f => f.key === key)) {
      setMsg({ kind: 'error', text: `Field "${label}" already exists.` });
      return;
    }
    const nextField: CategoryFieldDef = {
      key,
      label,
      type: newFieldType,
      required: newFieldReq || undefined,
    };
    await saveCategoryFields([...currentFields, nextField], `Added field "${label}" to ${currentSec.name}.`);
    setNewFieldLabel('');
    setNewFieldType('text');
    setNewFieldReq(false);
  }

  async function handleToggleFieldReq(key: string) {
    const next = currentFields.map(f => f.key === key ? { ...f, required: !f.required || undefined } : f);
    await saveCategoryFields(next, 'Updated required setting.');
  }

  async function handleDeleteField(f: CategoryFieldDef) {
    if (!window.confirm(`Remove form field "${f.label}"?`)) return;
    const next = currentFields.filter(x => x.key !== f.key);
    await saveCategoryFields(next, `Removed field "${f.label}".`);
  }

  function syncParent(nextAll: RackItem[]) {
    setSections(nextAll);
    onRacksChange(nextAll.filter(r => r.active !== false));
  }

  // ---- Section actions ----
  async function handleAddSection() {
    const name = newSecName.trim();
    if (!name) return;
    setBusy(true); setMsg(null);
    try {
      const created = await api.createSection(name);
      const next = [...sections, { ...created, active: true }].sort(byOrder);
      syncParent(next);
      setSelectedLetter(created.letter);
      setNewSecName('');
      setMsg({ kind: 'ok', text: `Added Part ${created.letter} · "${created.name}".` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSectionRename(letter: string) {
    const name = editSecVal.trim();
    if (!name) { setEditingSec(null); return; }
    setBusy(true); setMsg(null);
    try {
      const updated = await api.renameSection(letter, name);
      const next = sections.map(s => s.letter === letter ? { ...s, ...updated } : s);
      syncParent(next);
      setEditingSec(null);
      setMsg({ kind: 'ok', text: `Renamed Part ${letter} to "${name}".` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function handleMoveSection(idx: number, dir: -1 | 1) {
    const target = idx + dir;
    if (target < 0 || target >= sections.length) return;
    const swapped = sections.slice();
    [swapped[idx], swapped[target]] = [swapped[target], swapped[idx]];
    const order = swapped.map(s => s.letter);
    setBusy(true); setMsg(null);
    try {
      await api.reorderSections(order);
      const next = swapped.map((s, i) => ({ ...s, sortOrder: i }));
      syncParent(next);
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteSection(s: RackItem) {
    if ((s.count || 0) > 0) {
      setMsg({ kind: 'error', text: `Cannot delete Part ${s.letter} — ${s.count} case(s) stored here.` });
      return;
    }
    if (!window.confirm(`Delete section "Part ${s.letter} · ${s.name}"?`)) return;
    setBusy(true); setMsg(null);
    try {
      await api.deleteSection(s.letter);
      const next = sections.filter(x => x.letter !== s.letter);
      syncParent(next);
      if (selectedLetter === s.letter) setSelectedLetter(next[0]?.letter || '');
      setMsg({ kind: 'ok', text: `Removed Part ${s.letter} (${s.name}).` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  // ---- Item Type actions ----
  async function handleAddItem() {
    const name = newItemName.trim();
    if (!name || !selectedLetter) return;
    setBusy(true); setMsg(null);
    try {
      const created = await api.createItemType(selectedLetter, name, items.length);
      setItems(prev => [...prev, created].sort(byItemOrder));
      setNewItemName('');
      setAddingChip(false);
      setMsg({ kind: 'ok', text: `Added "${created.name}" to Part ${selectedLetter}.` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteItem(it: ItemType) {
    if ((it.caseCount || 0) > 0) {
      setMsg({ kind: 'error', text: `Cannot delete "${it.name}" — ${it.caseCount} case(s) use it.` });
      return;
    }
    if (!window.confirm(`Delete item type "${it.name}"?`)) return;
    setBusy(true); setMsg(null);
    try {
      await api.deleteItemType(it.id);
      setItems(prev => prev.filter(x => x.id !== it.id));
      setMsg({ kind: 'ok', text: `Deleted "${it.name}".` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSection(s: RackItem) {
    const nextActive = s.active === false ? true : false;
    setBusy(true); setMsg(null);
    try {
      await api.toggleSection(s.letter, nextActive);
      const fresh = (await api.sections('all')).slice().sort(byOrder);
      setSections(fresh);
      onRacksChange(fresh.filter(r => r.active !== false));
      setMsg({
        kind: 'ok',
        text: `Part ${s.letter} (${s.name}) is now ${nextActive ? 'ACTIVE (visible in registration & sections)' : 'INACTIVE (hidden for this station)'}.`,
      });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="view active msi-page" style={embedded ? { paddingTop: 0 } : undefined}>
      {!embedded && (
        <div className="msi-head">
          <div>
            <Link to="/locations" className="msi-back">← Back to Malkhana Sections</Link>
            <h1 className="msi-title">Manage Sections</h1>
            <div className="msi-sub">Add, rename, reorder, or toggle visibility of storage racks, almirahs &amp; yards for this station.</div>
          </div>
        </div>
      )}

      {msg && <div className={`form-msg show ${msg.kind}`} style={{ marginBottom: 12 }}>{msg.text}</div>}

      <div className="msi-card msi-single">
        {/* Single-column: Storage Sections (Locations) only */}
        <section className="msi-col msi-col-left msi-col-full">
          <div className="msi-col-head">
            <span className="msi-col-label">Malkhana Sections / Locations ({sections.length})</span>
          </div>
          <div className="msi-hint">
            Manage physical storage racks, almirahs &amp; yards here (fixed global <b>Part X</b> + Green/Red per-station toggle). Custom fields &amp; item types are managed in <b>Manage Categories</b>.
          </div>

          <div className="msi-list">
            {(() => {
              const activeSecs = sections.filter(s => s.active !== false);
              const inactiveSecs = sections.filter(s => s.active === false);
              const renderRow = (s: typeof sections[number]) => {
                const origIdx = sections.findIndex(x => x.letter === s.letter);
                const active = s.letter === selectedLetter;
                const isEditing = editingSec === s.letter;
                const deletable = (s.count || 0) === 0;
                return (
                  <div
                    key={s.letter}
                    className={`msi-sec-row${active ? ' active' : ''}${s.active === false ? ' is-inactive' : ''}`}
                    onClick={() => { if (!isEditing) setSelectedLetter(s.letter); }}
                  >
                    <div className="msi-sec-main">
                      {isEditing ? (
                        <div className="msi-inline-edit" onClick={e => e.stopPropagation()}>
                          <input
                            value={editSecVal}
                            onChange={e => setEditSecVal(e.target.value)}
                            onKeyDown={e => {
                              if (e.key === 'Enter') handleSaveSectionRename(s.letter);
                              if (e.key === 'Escape') setEditingSec(null);
                            }}
                            autoFocus
                            disabled={busy}
                          />
                          <button type="button" className="msi-icon-btn ok" onClick={() => handleSaveSectionRename(s.letter)} disabled={busy}>✓</button>
                          <button type="button" className="msi-icon-btn" onClick={() => setEditingSec(null)} disabled={busy}>✕</button>
                        </div>
                      ) : (
                        <div className="msi-sec-title-row">
                          <div className="msi-sec-name">Part {s.letter} · {s.name}</div>
                          <span className="msi-sec-count">{s.count || 0} {(s.count || 0) === 1 ? 'item' : 'items'}</span>
                        </div>
                      )}
                    </div>
                    {!isEditing && (
                      <div className="msi-row-acts" onClick={e => e.stopPropagation()}>
                        <button
                          type="button"
                          className={`msi-icon-btn msi-status-btn${s.active === false ? ' off' : ' on'}`}
                          title={s.active === false
                            ? `Inactive for this station — click to enable Part ${s.letter}`
                            : `Active for this station — click to disable Part ${s.letter}`}
                          aria-label={s.active === false ? `Enable Part ${s.letter}` : `Disable Part ${s.letter}`}
                          disabled={busy}
                          onClick={() => handleToggleSection(s)}
                        >
                          <span className={`msi-status-dot${s.active === false ? ' off' : ' on'}`} />
                        </button>
                        <button type="button" className="msi-icon-btn" title="Move up" disabled={busy || origIdx <= 0} onClick={() => handleMoveSection(origIdx, -1)}>↑</button>
                        <button type="button" className="msi-icon-btn" title="Move down" disabled={busy || origIdx === sections.length - 1} onClick={() => handleMoveSection(origIdx, 1)}>↓</button>
                        <button type="button" className="msi-icon-btn" title="Rename section" disabled={busy} onClick={() => { setEditingSec(s.letter); setEditSecVal(s.name); }}>✎</button>
                        <button
                          type="button"
                          className="msi-icon-btn del"
                          title={deletable ? 'Delete section' : `Cannot delete — ${s.count} case(s) here`}
                          disabled={busy || !deletable}
                          onClick={() => handleDeleteSection(s)}
                        >×</button>
                      </div>
                    )}
                  </div>
                );
              };
              return (
                <>
                  {activeSecs.map(s => renderRow(s))}
                  {inactiveSecs.length > 0 && (
                    <div className="msi-inactive-divider">Inactive ({inactiveSecs.length})</div>
                  )}
                  {inactiveSecs.map(s => renderRow(s))}
                </>
              );
            })()}
          </div>

          <div className="msi-add-bar">
            <input
              value={newSecName}
              onChange={e => setNewSecName(e.target.value)}
              onKeyDown={e => { if (e.key === 'Enter') handleAddSection(); }}
              placeholder="New section / location name…"
              disabled={busy}
            />
            <button type="button" className="btn small" onClick={handleAddSection} disabled={busy || !newSecName.trim()}>+ Add Section</button>
          </div>
        </section>
      </div>
    </div>
  );
}
