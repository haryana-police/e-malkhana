import React, { useEffect, useMemo, useRef, useState } from 'react';

export interface SearchableOption {
  value: string;
  label: string;
  sub?: string;
}

/**
 * Matches only when EVERY whitespace-separated token in `query` is the START
 * (prefix) of at least one word in `text` (split on whitespace, /, -, _, commas, parens).
 * Example: "h" matches "Heroin" & "PS Hathin", NOT "Almirah".
 */
export function wordPrefixMatch(text: string, query: string): boolean {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return true;
  const words = text.toLowerCase().split(/[\s/\-_,().]+/).filter(Boolean);
  return tokens.every(tok => words.some(w => w.startsWith(tok)));
}

/** Safely highlight word-start prefix matches using React nodes (no innerHTML). */
export function renderPrefixHighlight(text: string, query: string): React.ReactNode {
  const tokens = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || !text) return text;
  const escaped = tokens
    .sort((a, b) => b.length - a.length)
    .map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(`(^|[\\s/\\-_,(.])(${escaped.join('|')})`, 'gi');
  const out: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let idx = 0;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    if (m[1]) out.push(m[1]);
    out.push(<mark key={idx++}>{m[2]}</mark>);
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

interface Props {
  value: string;
  onChange: (value: string) => void;
  options: SearchableOption[];
  placeholder?: string;
  emptyText?: string;
  disabled?: boolean;
  required?: boolean;
  allowOther?: boolean;
  otherValue?: string;
  otherLabel?: string;
  className?: string;
}

export function SearchableSelect({
  value,
  onChange,
  options,
  placeholder = '— select —',
  emptyText = 'No matching option',
  disabled = false,
  required = false,
  allowOther = false,
  otherValue = '__OTHER__',
  otherLabel = 'Other (Type manually…)',
  className = '',
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const selectedLabel = useMemo(() => {
    if (allowOther && value === otherValue) return otherLabel;
    const hit = options.find(o => o.value === value);
    return hit ? hit.label : '';
  }, [value, options, allowOther, otherValue, otherLabel]);

  const filtered = useMemo(() => {
    const q = query.trim();
    if (!q) return options;
    return options.filter(o => wordPrefixMatch(`${o.label} ${o.sub || ''}`, q));
  }, [options, query]);

  useEffect(() => {
    setActiveIdx(filtered.length ? 0 : -1);
  }, [filtered.length, query]);

  useEffect(() => {
    function onDocDown(e: MouseEvent | TouchEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    }
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('touchstart', onDocDown, { passive: true });
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('touchstart', onDocDown);
    };
  }, []);

  function pick(val: string) {
    onChange(val);
    setOpen(false);
    setQuery('');
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (!open && (e.key === 'ArrowDown' || e.key === 'Enter')) {
      e.preventDefault();
      setOpen(true);
      return;
    }
    if (!open) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (filtered.length) setActiveIdx(i => (i + 1) % filtered.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (filtered.length) setActiveIdx(i => (i - 1 + filtered.length) % filtered.length);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeIdx >= 0 && filtered[activeIdx]) {
        pick(filtered[activeIdx].value);
      } else if (allowOther) {
        pick(otherValue);
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      setOpen(false);
      setQuery('');
    }
  }

  const displayValue = open ? query : selectedLabel;

  return (
    <div ref={wrapRef} className={`ss-combo ${className}${disabled ? ' is-disabled' : ''}`}>
      <div className="ss-combo-wrap">
        <input
          ref={inputRef}
          type="text"
          className="ss-combo-input"
          value={displayValue}
          placeholder={open ? (selectedLabel || placeholder) : placeholder}
          disabled={disabled}
          required={required && !value}
          autoComplete="off"
          onFocus={() => {
            if (disabled) return;
            setOpen(true);
            setQuery('');
          }}
          onChange={e => {
            setQuery(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={handleKeyDown}
        />
        {!disabled && (value || (open && query)) ? (
          <button
            type="button"
            className="ss-combo-clear"
            aria-label="Clear selection"
            onMouseDown={e => {
              e.preventDefault();
              if (open && query) {
                setQuery('');
              } else {
                onChange('');
                setQuery('');
                inputRef.current?.focus();
              }
            }}
          >×</button>
        ) : (
          <span className="ss-combo-caret" aria-hidden="true">▾</span>
        )}
      </div>

      {open && !disabled && (
        <div className="ss-combo-menu" role="listbox">
          <div className="ss-combo-meta">
            <span>{query.trim() ? `Starts with "${query.trim()}"` : 'Type to filter (word-start)'}</span>
            <span>{filtered.length}</span>
          </div>
          {filtered.length === 0 ? (
            <div className="ss-combo-empty">{emptyText}</div>
          ) : (
            filtered.map((opt, idx) => (
              <div
                key={opt.value}
                role="option"
                aria-selected={opt.value === value}
                className={`ss-combo-opt${idx === activeIdx ? ' active' : ''}${opt.value === value ? ' selected' : ''}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onMouseDown={e => e.preventDefault()}
                onClick={() => pick(opt.value)}
              >
                <span className="ss-combo-label">{renderPrefixHighlight(opt.label, query)}</span>
                {opt.sub && <span className="ss-combo-sub">{renderPrefixHighlight(opt.sub, query)}</span>}
              </div>
            ))
          )}
          {allowOther && (
            <div
              role="option"
              aria-selected={value === otherValue}
              className="ss-combo-opt other-opt"
              onMouseDown={e => e.preventDefault()}
              onClick={() => pick(otherValue)}
            >
              <span className="ss-combo-label">+ {otherLabel}</span>
              <span className="ss-combo-sub">Manual</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
