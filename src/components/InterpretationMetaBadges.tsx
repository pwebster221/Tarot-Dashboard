import React from 'react';
import { InterpretationMeta } from '../lib/ai';

export function InterpretationMetaBadges({ meta }: { meta?: InterpretationMeta | null }) {
  if (!meta) return null;
  const chips: Array<{ label: string; tone: 'gold' | 'amber' | 'slate' | 'emerald' }> = [];

  if (meta.spreadSkill) {
    chips.push({ label: `spread: ${meta.spreadSkill}`, tone: 'gold' });
  }
  if (meta.spreadDetailApplied) {
    chips.push({ label: 'spread detail', tone: 'slate' });
  }
  for (const fw of meta.frameworksApplied || []) {
    chips.push({ label: fw, tone: 'emerald' });
  }
  if (meta.model) {
    chips.push({
      label: meta.fallbackUsed ? `${meta.model} (fallback)` : meta.model,
      tone: meta.fallbackUsed ? 'amber' : 'slate',
    });
  }
  if (meta.reasoned) {
    chips.push({ label: 'verified reasoning', tone: 'gold' });
  }

  if (chips.length === 0) return null;

  const toneClass = {
    gold: 'bg-[#DEB564]/10 text-[#DEB564] border-[#DEB564]/30',
    amber: 'bg-amber-500/20 text-amber-200 border-amber-400/50',
    emerald: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30',
    slate: 'bg-white/5 text-[#FFFAE3]/55 border-white/10',
  };

  return (
    <div className="flex flex-wrap gap-1.5 mt-3 pt-2 border-t border-white/10">
      {chips.map((c, i) => (
        <span
          key={`${c.label}-${i}`}
          className={`px-2 py-0.5 rounded-full border text-[10px] tracking-wide ${toneClass[c.tone]}`}
        >
          {c.label}
        </span>
      ))}
    </div>
  );
}
