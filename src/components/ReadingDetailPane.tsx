import React, { useState, useEffect } from 'react';
import { Check, Sun, ArrowLeft, Sparkles, Loader2, Edit2, Save, Bookmark } from 'lucide-react';
import { DrawnCard, Reading } from '../types';
import Markdown from 'react-markdown';
import { generateDeepInterpretation, generateOracleInsight, fetchCardMeaning, InterpretationMeta } from '../lib/ai';
import { insightError, isInsightError } from '../lib/insightError';
import { useExtraReasoning } from '../lib/useExtraReasoning';
import { useFrameworks } from '../lib/useFrameworks';
import { ExtraReasoningToggle } from './ExtraReasoningToggle';
import { FrameworkSelector } from './FrameworkSelector';
import { InterpretationMetaBadges } from './InterpretationMetaBadges';

interface ReadingDetailPaneProps {
  reading: Reading | null;
  selectedCard: DrawnCard | null;
  onDeselectCard?: () => void;
  wide?: boolean;
}

export function ReadingDetailPane({ reading, selectedCard, onDeselectCard, wide = false }: ReadingDetailPaneProps) {
  const [isGenerating, setIsGenerating] = useState(false);
  const [insightCache, setInsightCache] = useState<Record<string, string>>({}); // newly generated
  const [metaCache, setMetaCache] = useState<Record<string, InterpretationMeta | undefined>>({});
  const [savedInsights, setSavedInsights] = useState<Record<string, string>>({}); // API-backed saved insights keyed by cardId
  // Saved insights the webhook marked stale (e.g. an Oracle whose reading's cards were edited since). Keyed like savedInsights.
  const [staleInsights, setStaleInsights] = useState<Record<string, boolean>>({});
  const [isEditingMeaning, setIsEditingMeaning] = useState(false);
  const [editedMeaning, setEditedMeaning] = useState('');
  const [cardImgError, setCardImgError] = useState(false);
  const [customMeanings, setCustomMeanings] = useState<Record<string, string>>({});
  // Gates meaning edits until persisted annotations have loaded, so a save can't
  // overwrite the note with a stale-empty customMeanings map (data-loss guard).
  const [annotationsLoaded, setAnnotationsLoaded] = useState(false);
  // Canonical card meanings fetched from the graph, keyed by card name.
  const [cardMeanings, setCardMeanings] = useState<Record<string, string>>({});
  // Independent per-card interpretation summaries, keyed the same as saved insights
  // (`card-<cardId>-<positionName>`). Feed the whole-spread Oracle synthesis and
  // gate it (Oracle requires every card interpreted). Mode-independent (latest wins).
  const [summaryCache, setSummaryCache] = useState<Record<string, string>>({});
  // Shared "Extra reasoning" preference (default on) — governs deep + oracle.
  const [extraReasoning, toggleExtraReasoning] = useExtraReasoning();
  const [frameworks, toggleFramework, clearFrameworks] = useFrameworks();
  const fwKey = frameworks.length ? frameworks.slice().sort().join(',') : 'none';

  // Fetch annotations (note + saved insights) whenever the displayed reading changes.
  useEffect(() => {
    if (!reading) return;
    setAnnotationsLoaded(false);
    (async () => {
      try {
        const res = await fetch(`/api/readings/${reading.id}/annotations`, { credentials: 'include' });
        if (!res.ok) throw new Error(`annotations fetch ${res.status}`);
        const data = await res.json() as { note: string | null; savedInsights: Array<{ card_id: string; text: string; summary?: string; stale?: boolean | null }> };

        // Hydrate saved insights: card_id in the API maps directly to the cacheKey used in state.
        const hydratedInsights: Record<string, string> = {};
        const hydratedSummaries: Record<string, string> = {};
        const hydratedStale: Record<string, boolean> = {};
        for (const s of data.savedInsights) {
          if (s.card_id) {
            hydratedInsights[s.card_id] = s.text;
            if (s.summary) hydratedSummaries[s.card_id] = s.summary;
            if (s.stale === true) hydratedStale[s.card_id] = true;
          }
        }
        setSavedInsights(hydratedInsights);
        setStaleInsights(hydratedStale);
        // Saved summaries count toward the Oracle gate across sessions.
        setSummaryCache(prev => ({ ...hydratedSummaries, ...prev }));

        // Hydrate custom meanings: stored as JSON in the single note field.
        if (data.note) {
          try {
            const parsed = JSON.parse(data.note);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              setCustomMeanings(parsed as Record<string, string>);
            }
          } catch {
            // Not JSON — ignore (plain text notes from older data; not used by this UI).
          }
        } else {
          setCustomMeanings({});
        }
      } catch (err) {
        console.error('[ReadingDetailPane] annotations fetch failed — degrading to empty state', err);
        // Don't crash the pane; leave state as-is.
      } finally {
        setAnnotationsLoaded(true);
      }
    })();
  }, [reading?.id]);

  // Fetch the canonical General Meaning from the graph when a card is selected.
  useEffect(() => {
    const name = selectedCard?.card.name;
    if (!name || cardMeanings[name] !== undefined) return;
    (async () => {
      const meaning = await fetchCardMeaning(name);
      if (meaning) setCardMeanings(prev => ({ ...prev, [name]: meaning }));
    })();
  }, [selectedCard?.card.name, cardMeanings]);

  // Reset edit state when card changes
  useEffect(() => {
    setIsEditingMeaning(false);
    if (selectedCard && reading) {
      setEditedMeaning(customMeanings[`${reading.id}_${selectedCard.position.id}`] ?? selectedCard.specificMeaning ?? '');
    }
  }, [selectedCard, reading, customMeanings]);

  const toggleSaveInsight = async (cacheKey: string, text: string) => {
    if (!reading) return;
    const isSaved = !!savedInsights[cacheKey];
    // Optimistic update
    if (isSaved) {
      setSavedInsights(prev => {
        const updated = { ...prev };
        delete updated[cacheKey];
        return updated;
      });
    } else {
      setSavedInsights(prev => ({ ...prev, [cacheKey]: text }));
    }
    // Persist
    try {
      if (isSaved) {
        await fetch(`/api/readings/${reading.id}/insights/saved`, {
          method: 'DELETE',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ cardId: cacheKey }),
        });
      } else {
        await fetch(`/api/readings/${reading.id}/insights/saved`, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          // Persist the card's summary alongside (per-card keys match summaryCache).
          body: JSON.stringify({ cardId: cacheKey, text, summary: summaryCache[cacheKey] || '' }),
        });
      }
    } catch (err) {
      console.error('[ReadingDetailPane] insight toggle persist failed', err);
      // Revert optimistic update on failure
      if (isSaved) {
        setSavedInsights(prev => ({ ...prev, [cacheKey]: text }));
      } else {
        setSavedInsights(prev => {
          const updated = { ...prev };
          delete updated[cacheKey];
          return updated;
        });
      }
    }
  };

  if (!reading) return null;

  const handleGenerateInterpretation = async () => {
    if (!selectedCard) return;
    // Fresh-insight cache is keyed by reasoning mode + frameworks so toggling regenerates
    // instead of returning another configuration's cached result.
    const cacheKey = `card-${selectedCard.card.id}-${selectedCard.position.name}-${extraReasoning ? 'r' : 's'}-${fwKey}`;
    // Already generated for this mode. A failure is not a result: it can be run again.
    if (insightCache[cacheKey] && !isInsightError(insightCache[cacheKey])) return;

    setIsGenerating(true);
    try {
      // Pass the "Specific Meaning in Spread" the user actually sees — a custom
      // per-position edit takes precedence over the card's default meaning.
      const resolvedMeaning =
        customMeanings[`${reading.id}_${selectedCard.position.id}`] ?? selectedCard.specificMeaning ?? '';
      const cardForAI = { ...selectedCard, specificMeaning: resolvedMeaning };
      const { result, summary, meta } = await generateDeepInterpretation(cardForAI, reading, extraReasoning, { frameworks });
      setInsightCache(prev => ({ ...prev, [cacheKey]: result }));
      setMetaCache(prev => ({ ...prev, [cacheKey]: meta }));
      // Store the independent summary (mode-independent key, matches saved-insight key).
      const sk = `card-${selectedCard.card.id}-${selectedCard.position.name}`;
      if (summary) setSummaryCache(prev => ({ ...prev, [sk]: summary }));
    } catch (err: any) {
      console.error(err);
      setInsightCache(prev => ({ ...prev, [cacheKey]: insightError(err) }));
    } finally {
      setIsGenerating(false);
    }
  };

  const handleGenerateOracleInsight = async () => {
    const cacheKey = `oracle-${reading.id}-${extraReasoning ? 'r' : 's'}-${fwKey}`;
    if (insightCache[cacheKey] && !isInsightError(insightCache[cacheKey])) return;
    if (!allCardsInterpreted) return; // gated: interpret every card first

    setIsGenerating(true);
    try {
      // Attach each card's independent interpretation summary so the synthesis
      // builds on the per-card (persona-grounded) reads.
      const readingWithSummaries = {
        ...reading,
        drawnCards: reading.drawnCards.map(dc => ({
          ...dc,
          summary: summaryCache[`card-${dc.card.id}-${dc.position.name}`] || '',
        })),
      };
      const { result, meta } = await generateOracleInsight(readingWithSummaries, extraReasoning, { frameworks });
      setInsightCache(prev => ({ ...prev, [cacheKey]: result }));
      setMetaCache(prev => ({ ...prev, [cacheKey]: meta }));
    } catch (err: any) {
      console.error(err);
      setInsightCache(prev => ({ ...prev, [cacheKey]: insightError(err) }));
    } finally {
      setIsGenerating(false);
    }
  };

  const currentDetailKey = selectedCard ? `card-${selectedCard.card.id}-${selectedCard.position.name}-${extraReasoning ? 'r' : 's'}-${fwKey}` : '';
  const currentOracleKey = `oracle-${reading.id}-${extraReasoning ? 'r' : 's'}-${fwKey}`;
  const currentDetailInsight = selectedCard ? insightCache[currentDetailKey] : null;
  const currentDetailMeta = selectedCard ? metaCache[currentDetailKey] : undefined;
  const currentOracleInsight = !selectedCard ? insightCache[currentOracleKey] : null;
  const currentOracleMeta = !selectedCard ? metaCache[currentOracleKey] : undefined;

  // Oracle gate: every drawn card must have a completed interpretation (summary)
  // before the whole-spread synthesis can run.
  const cardSummaryKey = (dc: DrawnCard) => `card-${dc.card.id}-${dc.position.name}`;
  const interpretedCount = reading.drawnCards.filter(dc => !!summaryCache[cardSummaryKey(dc)]).length;
  const allCardsInterpreted = reading.drawnCards.length > 0 && interpretedCount === reading.drawnCards.length;
  const proseSize = wide ? 'prose-base' : 'prose-sm';

  useEffect(() => {
    setCardImgError(false);
  }, [selectedCard?.card.id]);

  return (
    <section className="flex w-full bg-black/40 border-l border-white/10 flex-col h-full overflow-y-auto">
      <div className={wide ? 'p-8 pb-10 max-w-3xl mx-auto w-full' : 'p-6 lg:p-8 pb-8 w-full'}>
        {selectedCard ? (
          <>
            {onDeselectCard && (
              <button 
                onClick={onDeselectCard} 
                className="mb-6 flex items-center gap-2 text-[#FFFAE3]/40 hover:text-[#FFFAE3] transition-colors text-sm"
              >
                <ArrowLeft className="w-4 h-4" />
                <span>Back to Overview</span>
              </button>
            )}
            <div className="text-center mb-8">
              <div className="relative inline-block">
                <div className="w-40 h-64 bg-[#0D0D12] border-2 border-[#DEB564]/50 rounded-xl mx-auto shadow-[0_0_40px_rgba(212,175,55,0.15)] overflow-hidden relative group">
                  {!cardImgError ? (
                    <img
                      src={`/cards/${selectedCard.card.id}.png`}
                      alt={selectedCard.card.name}
                      onError={() => setCardImgError(true)}
                      className={`absolute inset-0 w-full h-full object-cover z-0 ${selectedCard.isReversed ? 'rotate-180' : ''}`}
                    />
                  ) : (
                    <div className="w-full h-full opacity-30 flex items-center justify-center">
                      <Sun className="w-24 h-24 text-[#DEB564]" strokeWidth={1} />
                    </div>
                  )}
                  <div className="absolute inset-0 bg-gradient-to-t from-black/90 via-transparent to-transparent z-10 pointer-events-none"></div>
                  <div className="p-3 text-center absolute bottom-2 w-full z-20 pointer-events-none">
                     <p className="text-amber-200 font-serif text-sm tracking-widest uppercase leading-tight">{selectedCard.card.name}</p>
                     <p className="text-[10px] text-[#DEB564]/80 uppercase tracking-widest mt-0.5">
                       {selectedCard.card.arcana} {selectedCard.card.numeral}{selectedCard.isReversed ? ' · Reversed' : ''}
                     </p>
                  </div>
                </div>
              </div>
            </div>

            <div className="space-y-6">
              <div>
                <h3 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80 mb-2">Position: {selectedCard.position.name}</h3>
                <p className="text-xs text-[#FFFAE3]/50 italic mb-2">{selectedCard.position.description}</p>
                <div className="bg-white/5 border border-white/10 p-3 rounded-lg relative group">
                   <div className="flex items-center justify-between mb-2">
                     <h4 className="text-[10px] uppercase text-[#FFFAE3]/40">Specific Meaning in Spread</h4>
                     {!isEditingMeaning ? (
                       <button
                         onClick={() => { if (annotationsLoaded) setIsEditingMeaning(true); }}
                         disabled={!annotationsLoaded}
                         className="text-[#FFFAE3]/40 hover:text-[#DEB564] transition-colors opacity-0 group-hover:opacity-100 p-1 disabled:opacity-30 disabled:cursor-not-allowed"
                         title={annotationsLoaded ? "Edit meaning" : "Loading saved meanings…"}
                       >
                         <Edit2 className="w-3 h-3" />
                       </button>
                     ) : (
                       <button
                         onClick={async () => {
                           setIsEditingMeaning(false);
                           const posId = `${reading.id}_${selectedCard.position.id}`;
                           const updated = { ...customMeanings, [posId]: editedMeaning };
                           setCustomMeanings(updated);
                           // Persist custom meanings as JSON in the single per-reading note.
                           try {
                             await fetch(`/api/readings/${reading.id}/note`, {
                               method: 'PUT',
                               credentials: 'include',
                               headers: { 'Content-Type': 'application/json' },
                               body: JSON.stringify({ text: JSON.stringify(updated) }),
                             });
                           } catch (err) {
                             console.error('[ReadingDetailPane] note persist failed', err);
                           }
                         }}
                         className="text-[#DEB564] hover:text-[#DEB564]/80 transition-colors p-1 flex items-center gap-1"
                         title="Save meaning"
                       >
                         <Save className="w-3 h-3" />
                         <span className="text-[10px]">Save</span>
                       </button>
                     )}
                   </div>
                   
                   {!isEditingMeaning ? (
                     <p className="text-sm text-amber-100/90 leading-relaxed whitespace-pre-wrap">
                       {customMeanings[`${reading.id}_${selectedCard.position.id}`] ?? selectedCard.specificMeaning ?? 'No specific meaning provided.'}
                     </p>
                   ) : (
                     <textarea
                       autoFocus
                       className="w-full bg-black/40 border border-white/20 rounded-md p-2 text-sm text-amber-100/90 leading-relaxed focus:outline-none focus:border-[#DEB564]/50 resize-y min-h-[100px]"
                       value={editedMeaning}
                       onChange={(e) => setEditedMeaning(e.target.value)}
                     />
                   )}
                </div>
              </div>

              <div>
                <h3 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80 mb-2">General Meaning</h3>
                <p className="text-sm text-[#FFFAE3]/80 leading-relaxed whitespace-pre-wrap">
                  {cardMeanings[selectedCard.card.name] ?? selectedCard.card.generalMeaning}
                </p>
              </div>

              <div className="h-px bg-gradient-to-r from-transparent via-white/10 to-transparent"></div>

              <div>
                <h3 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80 mb-2 border-b border-[#DEB564]/20 pb-2">
                  <span className="flex items-center gap-2">
                    <Sparkles className="w-3 h-3 text-[#DEB564]" /> AI Deep Interpretation
                  </span>
                </h3>
                  
                {(() => {
                  const cacheKey = `card-${selectedCard.card.id}-${selectedCard.position.name}`;
                  const saved = savedInsights[cacheKey];
                  const current = currentDetailInsight;
                  
                  return (
                    <div className="space-y-4 mt-4">
                      {saved && (
                        <div className="bg-emerald-950/20 rounded-lg p-4 border border-emerald-500/30">
                          <div className="flex items-center justify-between mb-2 pb-2 border-b border-emerald-500/20">
                            <h4 className="text-[10px] uppercase tracking-widest text-emerald-400 flex items-center gap-2">
                               <Bookmark className="w-3 h-3 fill-emerald-400" /> Saved Archive
                            </h4>
                            <button onClick={() => toggleSaveInsight(cacheKey, saved)} className="text-emerald-400 hover:text-emerald-300 transition-colors" title="Remove from Archives">
                              <Bookmark className="w-4 h-4 fill-emerald-500/20" />
                            </button>
                          </div>
                          <div className={`prose prose-invert ${proseSize} prose-p:leading-relaxed max-w-none text-emerald-100/80`}>
                             <Markdown>{saved}</Markdown>
                          </div>
                        </div>
                      )}
                      
                      {current && (!saved || current !== saved) && (
                        <div className="bg-[#2a0d4e]/40 rounded-lg p-4 border border-[#DEB564]/20">
                          <div className="flex items-center justify-between mb-2 pb-2 border-b border-[#DEB564]/20">
                            <h4 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80">Fresh Insight</h4>
                            <button onClick={() => toggleSaveInsight(cacheKey, current)} className="text-[#FFFAE3]/40 hover:text-emerald-400 transition-colors" title="Save to Archives">
                              <Bookmark className="w-4 h-4 opacity-50 hover:opacity-100" />
                            </button>
                          </div>
                          <div className={`prose prose-invert ${proseSize} prose-p:leading-relaxed max-w-none text-[#FFFAE3]/90`}>
                             <Markdown>{current}</Markdown>
                          </div>
                          <InterpretationMetaBadges meta={currentDetailMeta} />
                        </div>
                      )}
                      
                      <FrameworkSelector
                        selected={frameworks}
                        onToggle={toggleFramework}
                        onClear={clearFrameworks}
                        spreadType={reading.type}
                      />
                      <ExtraReasoningToggle checked={extraReasoning} onToggle={toggleExtraReasoning} />

                      <button
                        onClick={handleGenerateInterpretation}
                        disabled={isGenerating}
                        className="w-full py-3 bg-[#2a0d4e]/60 border border-[#DEB564]/30 text-[#FFFAE3]/90 rounded-lg text-xs hover:bg-[#2a0d4e]/60 transition-all font-medium flex items-center justify-center gap-2 disabled:opacity-50"
                      >
                        {isGenerating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                        {isGenerating ? (extraReasoning ? "Reasoning…" : "Consulting Graph…") : current || saved ? "Regenerate Insight" : extraReasoning ? "Ask Oracle (Deep Reasoning)" : "Ask Oracle (Use Context Graph)"}
                      </button>
                    </div>
                  );
                })()}
              </div>

            </div>
          </>
        ) : (
          <div className="flex flex-col h-full text-center py-10">
             <h3 className="text-xl font-serif text-amber-200 mb-2">Reading Overview</h3>
             <p className="text-xs text-[#FFFAE3]/60 mb-8 italic">Select a card in the spread to view its extensive insights.</p>
             
             <div className="text-left w-full space-y-6">
                <div className="bg-white/5 p-4 rounded-xl border border-white/5">
                   <h4 className="text-[10px] uppercase tracking-widest text-[#DEB564] mb-1">Querent & Question</h4>
                   <p className="text-[#FFFAE3]/90 text-sm font-medium">{reading.querent}</p>
                   <p className="text-[#FFFAE3]/60 text-sm leading-relaxed mt-1">"{reading.question}"</p>
                </div>

                {(() => {
                  // Cards-only edit lives in Esoteric Forms; the webhook refuses changes to any
                  // slot with a saved interpretation (same keys as savedInsights).
                  const lockedCount = reading.drawnCards.filter(dc => !!savedInsights[cardSummaryKey(dc)]).length;
                  const unsaved = reading.drawnCards.filter(dc => !!summaryCache[cardSummaryKey(dc)] && !savedInsights[cardSummaryKey(dc)]);
                  const editHref = `https://forms.pathsofreverence.com/tarot-reading?edit=${encodeURIComponent(reading.id)}`;
                  const total = reading.drawnCards.length;
                  return (
                    <div className="bg-white/5 p-4 rounded-xl border border-white/5 flex items-center justify-between gap-4">
                      <div>
                        <h4 className="text-[10px] uppercase tracking-widest text-[#DEB564] mb-1">Cards</h4>
                        <p className="text-[#FFFAE3]/60 text-xs leading-relaxed">
                          {!annotationsLoaded
                            ? 'Loading saved interpretations…'
                            : lockedCount === 0
                              ? 'No saved interpretations yet — every card can be changed.'
                              : lockedCount === total
                                ? 'Every card has a saved interpretation — the spread is locked.'
                                : `${lockedCount} of ${total} cards locked by saved interpretations.`}
                        </p>
                      </div>
                      <a
                        href={editHref}
                        target="_blank"
                        rel="noopener"
                        aria-disabled={!annotationsLoaded || lockedCount === total}
                        onClick={(e) => {
                          if (!annotationsLoaded || lockedCount === total) { e.preventDefault(); return; }
                          if (unsaved.length > 0 && !window.confirm(
                            `${unsaved.length} card${unsaved.length === 1 ? ' has' : 's have'} an interpretation that is not saved to Archives. ` +
                            `Unsaved interpretations do not lock their cards and will not survive a reload. Continue to edit?`)) {
                            e.preventDefault();
                          }
                        }}
                        className={`shrink-0 flex items-center gap-2 text-xs px-3 py-2 rounded-lg border transition-colors ${
                          !annotationsLoaded || lockedCount === total
                            ? 'border-white/10 text-[#FFFAE3]/30 cursor-not-allowed'
                            : 'border-[#DEB564]/40 text-[#FFFAE3]/80 hover:text-[#DEB564] hover:border-[#DEB564]'}`}
                        title={lockedCount === total && total > 0 ? 'All cards have saved interpretations' : 'Edit cards in Esoteric Forms'}
                      >
                        <Edit2 className="w-3 h-3" /> Edit cards
                      </a>
                    </div>
                  );
                })()}
                
                {reading.summary && (
                  <div>
                     <h4 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80 mb-1">Reader's Notes</h4>
                     <p className="text-amber-100/80 text-sm leading-relaxed whitespace-pre-wrap">{reading.summary}</p>
                  </div>
                )}

                {reading.interpretations && Object.entries(reading.interpretations).map(([key, value]) => {
                  // Only display global or large interpretation notes here
                  if (!value || ['past', 'present', 'future', 'challenge', 'above', 'below', 'advice', 'external', 'hopes_fears', 'outcome'].includes(key.toLowerCase())) return null;
                  if (reading.drawnCards.some(c => c.position.id === key || c.position.name === key)) return null;
                  
                  return (
                    <div key={key} className="mt-6">
                      <h4 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80 mb-1">
                        {key === 'spread' ? 'Spread Interpretation' : key === 'combined' ? 'Combined Interpretation' : `Interpretation: ${key}`}
                      </h4>
                      <div className="text-amber-100/90 text-sm leading-relaxed whitespace-pre-wrap bg-white/5 p-4 rounded-lg border border-white/5">
                        <Markdown>{value}</Markdown>
                      </div>
                    </div>
                  );
                })}
                
                <div className="h-px bg-gradient-to-r from-transparent via-white/10 to-transparent my-6"></div>

                <div>
                  <h3 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80 mb-2 border-b border-[#DEB564]/20 pb-2">
                    <span className="flex items-center gap-2">
                      <Sparkles className="w-3 h-3 text-[#DEB564]" /> AI Oracle Insight
                    </span>
                  </h3>
                  
                  {(() => {
                    const cacheKey = `oracle-${reading.id}`;
                    const saved = savedInsights[cacheKey];
                    const current = currentOracleInsight;
                  
                    return (
                      <div className="space-y-4 mt-4">
                        {saved && (
                          <div className="bg-emerald-950/20 rounded-lg p-4 border border-emerald-500/30">
                            <div className="flex items-center justify-between mb-2 pb-2 border-b border-emerald-500/20">
                              <h4 className="text-[10px] uppercase tracking-widest text-emerald-400 flex items-center gap-2">
                                 <Bookmark className="w-3 h-3 fill-emerald-400" /> Saved Archive
                                 {staleInsights[cacheKey] && (
                                   <span className="ml-2 px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 normal-case tracking-normal" title="The reading's cards were edited after this Oracle was saved. Regenerate to read the current spread.">
                                     stale — cards edited since
                                   </span>
                                 )}
                              </h4>
                              <button onClick={() => toggleSaveInsight(cacheKey, saved)} className="text-emerald-400 hover:text-emerald-300 transition-colors" title="Remove from Archives">
                                <Bookmark className="w-4 h-4 fill-emerald-500/20" />
                              </button>
                            </div>
                            <div className={`prose prose-invert ${proseSize} prose-p:leading-relaxed max-w-none text-emerald-100/80`}>
                               <Markdown>{saved}</Markdown>
                            </div>
                          </div>
                        )}
                        
                        {current && (!saved || current !== saved) && (
                          <div className="bg-[#2a0d4e]/40 rounded-lg p-4 border border-[#DEB564]/20">
                            <div className="flex items-center justify-between mb-2 pb-2 border-b border-[#DEB564]/20">
                              <h4 className="text-[10px] uppercase tracking-widest text-[#DEB564]/80">Fresh Insight</h4>
                              <button onClick={() => toggleSaveInsight(cacheKey, current)} className="text-[#FFFAE3]/40 hover:text-emerald-400 transition-colors" title="Save to Archives">
                                <Bookmark className="w-4 h-4 opacity-50 hover:opacity-100" />
                              </button>
                            </div>
                            <div className={`prose prose-invert ${proseSize} prose-p:leading-relaxed max-w-none text-[#FFFAE3]/90`}>
                               <Markdown>{current}</Markdown>
                            </div>
                            <InterpretationMetaBadges meta={currentOracleMeta} />
                          </div>
                        )}
                        
                        <FrameworkSelector
                          selected={frameworks}
                          onToggle={toggleFramework}
                          onClear={clearFrameworks}
                          spreadType={reading.type}
                        />
                        <ExtraReasoningToggle checked={extraReasoning} onToggle={toggleExtraReasoning} />

                        {!allCardsInterpreted && (
                          <div className="text-[10px] text-[#DEB564]/70 bg-[#DEB564]/5 border border-[#DEB564]/20 rounded-md px-3 py-2 text-center">
                            Interpret every card first — {interpretedCount}/{reading.drawnCards.length} done.
                            The whole-spread synthesis builds on each card’s interpretation.
                          </div>
                        )}
                        <button
                          onClick={handleGenerateOracleInsight}
                          disabled={isGenerating || !allCardsInterpreted}
                          title={!allCardsInterpreted ? `Interpret all ${reading.drawnCards.length} cards first (${interpretedCount} done)` : undefined}
                          className="w-full py-4 bg-[#2a0d4e]/60 border border-[#DEB564]/30 text-[#FFFAE3]/90 rounded-lg text-sm hover:bg-[#2a0d4e]/60 transition-all font-medium flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
                        >
                          {isGenerating ? <Loader2 className="w-5 h-5 animate-spin" /> : <Sparkles className="w-5 h-5" />}
                          {isGenerating ? (extraReasoning ? "Reasoning…" : "Synthesizing Insight…") : current || saved ? "Regenerate Insight" : extraReasoning ? "Generate Oracle Insight (Deep Reasoning)" : "Generate Oracle Insight"}
                        </button>
                      </div>
                    );
                  })()}
                </div>
             </div>
          </div>
        )}
      </div>
        
    </section>
  );
}
