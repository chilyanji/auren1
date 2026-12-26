import { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import './FilterGroup.css';

const EMPTY = {};

export default function FilterGroup({
  title, options, selected = [], counts = EMPTY, onToggle, defaultOpen = true,
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="fgr-root">
      <button
        type="button"
        className="fgr-head"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        {title}
        <ChevronDown
          size={15}
          strokeWidth={1.6}
          style={{ transform: open ? undefined : 'rotate(-90deg)' }}
        />
      </button>

      {open && (
        <ul className="fgr-list">
          {options.map((o) => {
            const checked = selected.includes(o.value);
            const count = counts[o.value];
            const disabled = count === 0 && !checked;
            return (
              <li key={o.value}>
                <label className={`fgr-opt${disabled ? ' is-disabled' : ''}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled}
                    onChange={() => onToggle(o.value)}
                  />
                  <span className="fgr-box" aria-hidden="true" />
                  <span className="fgr-label">{o.label}</span>
                  {count != null && <span className="fgr-count">{count}</span>}
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
