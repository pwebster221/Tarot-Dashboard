import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Sparkles } from 'lucide-react';
import { fetchSkills, SkillSummary } from '../lib/ai';

interface Props {
  selected: string[];
  onToggle: (id: string) => void;
  onClear?: () => void;
  spreadType?: string | null;
}

export function FrameworkSelector({ selected, onToggle, onClear, spreadType }: Props) {
  const [open, setOpen] = useState(false);
  const [frameworks, setFrameworks] = useState<SkillSummary[]>([]);
  const [spreadSkill, setSpreadSkill] = useState<SkillSummary | null>(null);

  useEffect(() => {
    let active = true;
    fetchSkills().then((all) => {
      if (!active) return;
      setFrameworks(all.filter((s) => s.kind === 'framework'));
      if (spreadType) {
        const norm = spreadType.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
        const match = all.find(
          (s) => s.kind === 'spread' && (s.spreadTypes || []).some(
            (t) => t.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') === norm,
          ),
        );
        setSpreadSkill(match || null);
      } else {
        setSpreadSkill(null);
      }
    }).catch(() => {});
    return () => { active = false; };
  }, [spreadType]);

  return (
    <div className="rounded-lg border border-white/10 bg-white/[0.03] px-3 py-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          className="flex items-center gap-2 text-[#FFFAE3]/75 hover:text-[#DEB564] transition-colors flex-1 text-left"
        >
          <Sparkles className="w-3.5 h-3.5 text-[#DEB564]/70 shrink-0" />
          <span className="text-[10px] uppercase tracking-widest">
            Frameworks{selected.length ? ` (${selected.length})` : ''}
          </span>
          {spreadSkill && (
            <span className="ml-1 px-1.5 py-0.5 rounded bg-[#DEB564]/15 text-[#DEB564] border border-[#DEB564]/30 text-[10px] normal-case tracking-normal truncate max-w-[160px]" title={spreadSkill.description}>
              {spreadSkill.id}
            </span>
          )}
          <span className="ml-auto text-[#FFFAE3]/40">
            {open ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
          </span>
        </button>
        {selected.length > 0 && onClear && (
          <button type="button" onClick={onClear} className="text-[10px] text-[#FFFAE3]/40 hover:text-[#FFFAE3]/80">
            Clear
          </button>
        )}
      </div>

      {open && (
        <div className="mt-2.5 pt-2 border-t border-white/10 flex flex-wrap gap-1.5">
          {frameworks.length === 0 ? (
            <span className="text-[11px] text-[#FFFAE3]/40 italic">No framework skills available.</span>
          ) : frameworks.map((fw) => {
            const active = selected.includes(fw.id);
            return (
              <button
                key={fw.id}
                type="button"
                onClick={() => onToggle(fw.id)}
                title={fw.description}
                className={`px-2 py-1 rounded border text-[11px] transition-colors ${
                  active
                    ? 'bg-[#DEB564]/20 border-[#DEB564]/60 text-amber-200'
                    : 'bg-black/30 border-white/15 text-[#FFFAE3]/65 hover:border-[#DEB564]/40 hover:text-[#FFFAE3]'
                }`}
              >
                {fw.name}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
