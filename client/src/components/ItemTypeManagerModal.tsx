import { useEffect, useMemo, useState } from 'react';
import { api } from '../api';
import type { RackItem, ItemType } from '../types';

interface Props {
  open: boolean;
  // The full set of sections (active + inactive) so the manager can
  // show a tab per section.  We mirror sections A–E and any the
  // admin added later — each gets its own independent item-type list.
  racks: RackItem[];
  onClose: () => void;
  onSaved?: (racks: RackItem[]) => void;
  asPage?: boolean;
}

// One section's editable working state.  `draft` holds the live name of
// every row; `activeMap` holds the soft-delete flag; `order` is the
// current sort sequence (array of ids) so the up/down buttons reorder
// without a round-trip per click.
interface SectionState {
  byId: Record<number, ItemType>;
  order: number[];
  draft: Record<number, string>;
  activeMap: Record<number, boolean>;
}

function blankSection(): SectionState {
  return { byId: {}, order: [], draft: {}, activeMap: {} };
}

// Build a per-section map of working state from the server's ItemType[]
// rows.  Each section is independent — editing Part A's list never
// touches Part B's.
function buildStates(rows: ItemType[], racks: RackItem[]): Record<string, SectionState> {
  const out: Record<string, SectionState> = {};
  for (const r of racks) out[r.letter] = blankSection();
  for (const t of rows) {
    const letter = t.sectionLetter;
    if (!out[letter]) out[letter] = blankSection();
    out[letter].byId[t.id] = t;
    out[letter].order.push(t.id);
    out[letter].draft[t.id] = t.name;
    out[letter].activeMap[t.id] = t.active !== false;
  }
  // Keep each section's order sorted by server sortOrder (then name),
  // so the initial render matches the stored sequence.
  for (const k of Object.keys(out)) {
    out[k].order.sort((a, b) => {
      const xa = out[k].byId[a], xb = out[k].byId[b];
      return (xa.sortOrder || 0) - (xb.sortOrder || 0) || xa.name.localeCompare(xb.name);
    });
  }
  return out;
}

export function ItemTypeManagerModal({ open, racks, onClose, onSaved, asPage = false }: Props) {
  const activeRacks = racks.length ? racks : ([
    { letter: 'A', name: 'Narcotics Rack', count: 0, active: true },
    { letter: 'B', name: 'Weapons Almirah', count: 0, active: true },
    { letter: 'C', name: 'Documents & Cash', count: 0, active: true },
    { letter: 'D', name: 'Vehicles Yard', count: 0, active: true },
    { letter: 'E', name: 'Biological / Viscera', count: 0, active: true },
  ] as RackItem[]);

  const [states, setStates]   = useState<Record<string, SectionState>>({});
  const [tab, setTab]           = useState<string>('A');
  const [busy, setBusy]         = useState(false);
  const [msg, setMsg]           = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const [newName, setNewName]   = useState('');
  const [delTarget, setDelTarget] = useState<ItemType | null>(null);
  const [dirty, setDirty]       = useState<Record<string, boolean>>({});

  // --- Section (Narcotics Rack / Weapons Almirah / …) CRUD, kept INDEPENDENT
  //     from Malkhana Sections' A/B/C/D letter design.  The tabs above are the
  //     same sections, but here the user can rename / add / remove them
  //     directly without touching the sidebar's letter-coded manager. ---
  const [sectionDraft, setSectionDraft]       = useState<Record<string, string>>({});
  const [editSection, setEditSection]         = useState<string | null>(null);
  const [newSectionName, setNewSectionName]   = useState('');
  const [delSection, setDelSection]           = useState<RackItem | null>(null);

  // local mirror of racks so tab edits (rename/add/delete) reflect immediately
  // without a full reload.  Parent (App) holds the source of truth via onSaved.
  const [rackMirror, setRackMirror] = useState<RackItem[] | null>(null);
  const liveRacks = rackMirror ?? activeRacks;
  function pushRacks(next: RackItem[]) { setRackMirror(next); }

  // Seed once when opened.
  useEffect(() => {
    if (!open && !asPage) return;
    setMsg(null); setNewName(''); setDelTarget(null); setDirty({});
    api.itemTypes().then(rows => {
      const s = buildStates(rows, activeRacks);
      setStates(s);
      const first = activeRacks[0]?.letter || Object.keys(s)[0] || 'A';
      setTab(first);
    }).catch(e => setMsg({ kind: 'error', text: (e as Error).message }));
  }, [open, asPage]); // eslint-disable-line react-hooks/exhaustive-deps

  const sec = states[tab] || blankSection();
  const rackName = liveRacks.find(r => r.letter === tab)?.name || `Part ${tab}`;

  // Ordered list of item-types for the active tab.  MUST be declared BEFORE
  // the `if (!open) return null;` below — calling a hook after an early
  // return changes the hook order between open/closed renders and React
  // throws ("change in the order of Hooks called"), which crashed the modal
  // and left it blank when opened.
  const visible = useMemo(() => {
    return sec.order.map(id => sec.byId[id]).filter(Boolean);
  }, [sec]);

  if (!open && !asPage) return null;

  function markDirty(letter: string) {
    setDirty(d => ({ ...d, [letter]: true }));
  }

  function setDraftName(id: number, name: string) {
    setStates(s => ({ ...s, [tab]: { ...s[tab], draft: { ...s[tab].draft, [id]: name } } }));
    markDirty(tab);
  }

  // ---- Reorder (up/down) ----
  function move(id: number, dir: -1 | 1) {
    setStates(s => {
      const cur = s[tab];
      const idx = cur.order.indexOf(id);
      const ni = idx + dir;
      if (idx < 0 || ni < 0 || ni >= cur.order.length) return s;
      const next = [...cur.order];
      [next[idx], next[ni]] = [next[ni], next[idx]];
      return { ...s, [tab]: { ...cur, order: next } };
    });
    markDirty(tab);
  }

  // ---- Soft delete / restore ----
  function toggleActive(id: number) {
    setStates(s => {
      const cur = s[tab];
      const next = !cur.activeMap[id];
      return { ...s, [tab]: { ...cur, activeMap: { ...cur.activeMap, [id]: next } } };
    });
    markDirty(tab);
  }

  // ===== Section CRUD (Narcotics Rack / Weapons Almirah / …) — independent of
  //       the sidebar's A/B/C/D Malkhana Sections manager. =====
  function startEditSection(letter: string) {
    setEditSection(letter);
    setSectionDraft(d => ({ ...d, [letter]: activeRacks.find(r => r.letter === letter)?.name ?? '' }));
  }

  async function commitSectionRename(letter: string) {
    const name = (sectionDraft[letter] ?? '').trim();
    const cur = activeRacks.find(r => r.letter === letter);
    if (!name || !cur || name === cur.name) { setEditSection(null); return; }
    setBusy(true); setMsg(null);
    try {
      const updated = await api.renameSection(letter, name);
      const nextRacks = activeRacks.map(r => r.letter === letter ? { ...r, name: updated.name } : r);
      // also refresh the parent (sidebar) + this modal's tab list
      onSaved?.(nextRacks);
      pushRacks(nextRacks);
      setEditSection(null);
      setMsg({ kind: 'ok', text: `Renamed to "${updated.name}".` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function addSection() {
    const name = newSectionName.trim();
    if (!name) { setMsg({ kind: 'error', text: 'Enter a name for the new section.' }); return; }
    setBusy(true); setMsg(null);
    try {
      const created = await api.createSection(name);
      const nextRacks = [...activeRacks, { ...created, active: true }];
      onSaved?.(nextRacks);
      pushRacks(nextRacks);
      setNewSectionName('');
      setTab(created.letter);
      setMsg({ kind: 'ok', text: `Added section "${created.name}".` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function confirmDeleteSection() {
    if (!delSection) return;
    setBusy(true); setMsg(null);
    try {
      await api.deleteSection(delSection.letter);
      const nextRacks = activeRacks.filter(r => r.letter !== delSection.letter);
      onSaved?.(nextRacks);
      pushRacks(nextRacks);
      // if we deleted the tab we were viewing, jump to the first remaining one
      if (tab === delSection.letter) setTab(nextRacks[0]?.letter || 'A');
      setDelSection(null);
      setMsg({ kind: 'ok', text: `Removed section "${delSection.name}".` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  // ---- Add ----
  async function addType() {
    const name = newName.trim();
    if (!name) { setMsg({ kind: 'error', text: 'Enter the new item type name.' }); return; }
    setBusy(true); setMsg(null);
    try {
      const created = await api.createItemType(tab, name);
      setStates(s => {
        const cur = s[tab] || blankSection();
        return {
          ...s,
          [tab]: {
            ...cur,
            byId: { ...cur.byId, [created.id]: created },
            order: [...cur.order, created.id],
            draft: { ...cur.draft, [created.id]: created.name },
            activeMap: { ...cur.activeMap, [created.id]: true },
          },
        };
      });
      setNewName('');
      setMsg({ kind: 'ok', text: `Added "${created.name}" to Part ${tab}.` });
      setDirty(d => ({ ...d, [tab]: true }));
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  // ---- Save (only dirty sections) ----
  async function save() {
    setBusy(true); setMsg(null);
    const letters = Object.keys(dirty).filter(l => dirty[l]);
    try {
      let changed = 0;
      for (const letter of letters) {
        const st = states[letter];
        if (!st) continue;
        // 1) name edits
        for (const id of st.order) {
          const t = st.byId[id];
          const name = (st.draft[id] ?? '').trim();
          if (name && name !== t.name) {
            await api.updateItemType(id, { name });
            st.byId[id] = { ...t, name };
            changed++;
          }
        }
        // 2) active toggles
        for (const id of st.order) {
          const t = st.byId[id];
          const next = st.activeMap[id] !== false;
          if (next !== (t.active !== false)) {
            await api.updateItemType(id, { active: next });
            st.byId[id] = { ...t, active: next };
            changed++;
          }
        }
        // 3) reorder — compute target sortOrder from the new sequence
        st.order.forEach((id, i) => {
          const t = st.byId[id];
          if ((t.sortOrder || 0) !== i * 10) {
            // fire-and-forget; the server persists sortOrder
            api.updateItemType(id, { sortOrder: i * 10 }).then(() => {
              st.byId[id] = { ...st.byId[id], sortOrder: i * 10 };
            }).catch(() => { /* surfaced on next reload */ });
          }
        });
      }
      if (changed === 0) {
        setMsg({ kind: 'ok', text: 'No changes to save.' });
      } else {
        setMsg({ kind: 'ok', text: `Saved ${changed} change(s) across ${letters.length} section(s).` });
      }
      setDirty({});
      setTimeout(() => { onClose(); setMsg(null); }, 700);
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete() {
    if (!delTarget) return;
    setBusy(true); setMsg(null);
    try {
      await api.deleteItemType(delTarget.id);
      setStates(s => {
        const cur = s[delTarget.sectionLetter] || blankSection();
        const nextById = { ...cur.byId }; delete nextById[delTarget.id];
        const nextDraft = { ...cur.draft }; delete nextDraft[delTarget.id];
        const nextActive = { ...cur.activeMap }; delete nextActive[delTarget.id];
        return {
          ...s,
          [delTarget.sectionLetter]: {
            ...cur,
            byId: nextById,
            order: cur.order.filter(x => x !== delTarget.id),
            draft: nextDraft,
            activeMap: nextActive,
          },
        };
      });
      setDelTarget(null);
      setMsg({ kind: 'ok', text: `Removed "${delTarget.name}" from Part ${delTarget.sectionLetter}.` });
    } catch (e) {
      setMsg({ kind: 'error', text: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  const totalTypes = Object.values(states).reduce((n, s) => n + s.order.length, 0);

  return (
    <div className="overlay open" onClick={e => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="form-card itemtype-modal-card" style={{ maxWidth: 760, maxHeight: '92vh', overflow: 'auto' }}>
        <div className="itemtype-modal-head">
          <h3>System Setting — Item Types</h3>
          <button className="tag-close itemtype-modal-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="sub">
          Each Malkhana section has its <b>own independent list</b> of item types. Pick a
          section above, then add, rename, reorder, or soft-delete types. Deleted
          types stay hidden from the “Register New Case Property” dropdown but their
          existing cases keep resolving to the saved name. Changes reflect in the
          dropdown immediately after you save.
        </div>

        {/* Section selector — plain section NAMES only (no A/B/C/D letter
            badges).  Each tab is also editable: click to select, the ✎
            toggles an inline rename, × removes an empty section, and the final
            “+ Add section” tab creates a new one.  This is the SAME data as
            Malkhana Sections but edited here without the letter-coded UI. */}
        <div className="itemtype-tabs">
          {liveRacks.map(r => (
            <div
              key={r.letter}
              className={`itemtype-tab-wrap${tab === r.letter ? ' active' : ''}`}
            >
              {editSection === r.letter ? (
                <input
                  className="itemtype-tab-rename"
                  autoFocus
                  value={sectionDraft[r.letter] ?? r.name}
                  onChange={e => setSectionDraft(d => ({ ...d, [r.letter]: e.target.value }))}
                  onBlur={() => commitSectionRename(r.letter)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
                    if (e.key === 'Escape') setEditSection(null);
                  }}
                  disabled={busy}
                />
              ) : (
                <button
                  type="button"
                  className={`itemtype-tab${tab === r.letter ? ' active' : ''}`}
                  onClick={() => setTab(r.letter)}
                  disabled={busy}
                >
                  <span className="itemtype-tab-name">{r.name}</span>
                </button>
              )}
              {editSection !== r.letter && (
                <span className="itemtype-tab-edit">
                  <button
                    type="button" className="icon-btn tiny" title="Rename section"
                    onClick={() => startEditSection(r.letter)} disabled={busy}
                  >✎</button>
                  <button
                    type="button" className="icon-btn tiny" title={r.count > 0 ? `Cannot delete — ${r.count} case(s) here` : `Delete "${r.name}"`}
                    onClick={() => setDelSection(r)} disabled={busy || r.count > 0}
                    style={{
                      marginLeft: 2,
                      color: r.count > 0 ? 'var(--slate-soft)' : 'var(--seal-red)',
                      borderColor: r.count > 0 ? 'var(--line)' : 'var(--seal-red)',
                      cursor: r.count > 0 ? 'not-allowed' : 'pointer',
                    }}
                  >×</button>
                </span>
              )}
            </div>
          ))}

          {/* Add-section tab */}
          <div className="itemtype-tab-wrap add">
            {editSection === '__new__' ? (
              <input
                className="itemtype-tab-rename"
                autoFocus
                placeholder="New section name"
                value={newSectionName}
                onChange={e => setNewSectionName(e.target.value)}
                onBlur={() => { if (!newSectionName.trim()) setEditSection(null); else addSection(); }}
                onKeyDown={e => {
                  if (e.key === 'Enter') addSection();
                  if (e.key === 'Escape') setEditSection(null);
                }}
                disabled={busy}
              />
            ) : (
              <button
                type="button"
                className="itemtype-tab add-tab"
                onClick={() => { setEditSection('__new__'); }}
                disabled={busy}
                title="Add a new section"
              >+ Add section</button>
            )}
          </div>
        </div>

        <div className="itemtype-section-head">
          <span className="itemtype-section-label">Section:</span>
          {rackName}
          <span className="itemtype-count">{visible.length} type{visible.length === 1 ? '' : 's'}</span>
        </div>

        <div className="itemtype-list">
          {visible.length === 0 && (
            <div className="sub" style={{ padding: 16, textAlign: 'center' }}>
              No item types yet — add the first one below.
            </div>
          )}
          {visible.map((t, i) => {
            const inactive = sec.activeMap[t.id] === false;
            const deletable = (t.caseCount || 0) === 0;
            return (
              <div
                key={t.id}
                className="itemtype-row"
                style={inactive ? { opacity: 0.55, background: 'rgba(162,62,44,0.05)' } : undefined}
              >
                <div className="itemtype-row-name">
                  <input
                    value={sec.draft[t.id] ?? t.name}
                    onChange={e => setDraftName(t.id, e.target.value)}
                    placeholder="item type name"
                    disabled={busy}
                  />
                  <span className="itemtype-case-badge" title={`${t.caseCount || 0} case(s) use this type`}>
                    {t.caseCount || 0} case{(t.caseCount || 0) === 1 ? '' : 's'}
                  </span>
                </div>
                <div className="itemtype-row-actions">
                  <button
                    type="button" className="icon-btn" title="Move up"
                    onClick={() => move(t.id, -1)} disabled={busy || i === 0}
                  >↑</button>
                  <button
                    type="button" className="icon-btn" title="Move down"
                    onClick={() => move(t.id, 1)} disabled={busy || i === visible.length - 1}
                  >↓</button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={inactive ? 'Reactivate' : 'Soft-delete (hide from dropdown)'}
                    onClick={() => toggleActive(t.id)}
                    disabled={busy}
                    style={{
                      marginLeft: 6,
                      color: inactive ? 'var(--olive)' : 'var(--slate-soft)',
                      borderColor: inactive ? 'var(--olive)' : 'var(--line)',
                    }}
                  >{inactive ? '⊕' : '⊖'}</button>
                  <button
                    type="button"
                    className="icon-btn"
                    title={deletable ? `Delete "${t.name}"` : `Cannot delete — ${t.caseCount} case(s) use it`}
                    onClick={() => setDelTarget(t)}
                    disabled={busy || !deletable}
                    style={{
                      marginLeft: 6,
                      color: deletable ? 'var(--seal-red)' : 'var(--slate-soft)',
                      borderColor: deletable ? 'var(--seal-red)' : 'var(--line)',
                      cursor: deletable ? 'pointer' : 'not-allowed',
                    }}
                  >×</button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="itemtype-add">
          <div className="sub" style={{ margin: 0, flex: '0 0 auto', paddingRight: 8 }}>+ Add item type to {rackName}</div>
          <input
            value={newName}
            onChange={e => setNewName(e.target.value)}
            placeholder="e.g. Smack, Pistol (.32), Stamp paper…"
            disabled={busy}
            onKeyDown={e => { if (e.key === 'Enter') addType(); }}
            style={{ flex: 1 }}
          />
          <button className="btn" type="button" onClick={addType} disabled={busy || !newName.trim()}>Add</button>
        </div>

        {msg && <div className={`form-msg show ${msg.kind}`}>{msg.text}</div>}

        <div className="form-actions">
          <button className="btn ghost" onClick={onClose} disabled={busy}>Close</button>
          <button className="btn" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save all'}</button>
        </div>

        {delTarget && (
          <div className="overlay open" onClick={e => { if (e.target === e.currentTarget && !busy) setDelTarget(null); }}>
            <div className="form-card" style={{ maxWidth: 380 }}>
              <h3>Delete “{delTarget.name}”?</h3>
              <div className="sub" style={{ marginBottom: 16 }}>
                This item type will be removed from Part {delTarget.sectionLetter}'s list.
                {delTarget.caseCount > 0 && (
                  <div style={{ color: 'var(--seal-red)', marginTop: 6 }}>
                    {delTarget.caseCount} case(s) still use this type — reassign them first.
                  </div>
                )}
              </div>
              <div className="form-actions">
                <button className="btn ghost" onClick={() => setDelTarget(null)} disabled={busy}>Cancel</button>
                <button
                  className="btn"
                  onClick={confirmDelete}
                  disabled={busy || delTarget.caseCount > 0}
                  style={{ background: 'var(--seal-red)', borderColor: 'var(--seal-red)' }}
                >
                  {busy ? 'Deleting…' : 'Delete type'}
                </button>
              </div>
            </div>
          </div>
        )}

        {delSection && (
          <div className="overlay open" onClick={e => { if (e.target === e.currentTarget && !busy) setDelSection(null); }}>
            <div className="form-card" style={{ maxWidth: 380 }}>
              <h3>Delete section “{delSection.name}”?</h3>
              <div className="sub" style={{ marginBottom: 16 }}>
                The section <b>“{delSection.name}”</b> will be removed.
                {delSection.count > 0 ? (
                  <div style={{ color: 'var(--seal-red)', marginTop: 6 }}>
                    {delSection.count} case(s) are still stored here — move or dispose them first.
                  </div>
                ) : (
                  <div style={{ color: 'var(--olive)', marginTop: 6 }}>
                    This section is empty, so it can be safely removed.
                  </div>
                )}
              </div>
              <div className="form-actions">
                <button className="btn ghost" onClick={() => setDelSection(null)} disabled={busy}>Cancel</button>
                <button
                  className="btn"
                  onClick={confirmDeleteSection}
                  disabled={busy || delSection.count > 0}
                  style={{ background: 'var(--seal-red)', borderColor: 'var(--seal-red)' }}
                >
                  {busy ? 'Deleting…' : 'Delete section'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
