"use client";

import Link from "next/link";
import { useActionState, useRef, useState, useTransition, type FormEvent } from "react";
import { Alert, Badge, Button, Field, Select, Textarea } from "@/components/ui.tsx";
import { LANGUAGES, LANGUAGE_BY_CODE, PURPOSES, THEMES, VIDEO_FORMATS, type Format } from "@/lib/studio/catalog.ts";
import { suggestStyles } from "@/lib/studio/planner.ts";
import { DURATION_CHOICES, clampDuration, defaultDurationSec, defaultThemeFor, durationLabel, engineView, MAX_BRIEF_CHARS, NO_THEME, stepDuration, type RunFormPrefill } from "@/lib/studio/run-config.ts";
import { HERMES_RENDER_LABEL, HTML_DESIGN_BADGE, LAB_TRIAL_BADGE, TRIAL_BADGE, TRIAL_LABEL } from "@/lib/studio/style-registry.ts";
import { SFX_MODE_LABEL, SFX_MODES } from "@/lib/studio/sound.ts";
import type { OfferedTemplate } from "@/lib/studio/trial-batch.ts";
import { MUSE } from "../studio-form.tsx";
import { REVIEW_MODES, REVIEW_MODE_HINT, REVIEW_MODE_LABEL, type ReviewMode } from "@/lib/studio/review-mode.ts";
import { startRunAction, testHermesAction, type HermesTestState } from "./actions.ts";

export interface RunFormChannel {
  id: string;
  name: string;
  category: string;
  categoryLabel: string;
  plan: string;
  autonomy: string;
}
/** A style New Video offers: a Listed or Trial pack's template, or a lab trial of a Draft or Lab pack. */
export type RunFormTemplate = Omit<OfferedTemplate, "trial"> & { trial?: boolean };
export interface RunFormOptions {
  channels: RunFormChannel[];
  /** Listed style packs a worker reports. */
  templates: RunFormTemplate[];
  /** Trial style packs a worker reports, offered in their own research-only section. */
  trialTemplates?: RunFormTemplate[];
  /** Listed or Trial styles no worker reports yet, as plain labels. */
  waiting?: string[];
  /** A lab trial of a Draft or Lab pack (from Styles or a study), offered only when the page was opened for it. */
  labTemplates?: RunFormTemplate[];
  /** Capabilities enrolled workers report, from the stored rows. */
  capabilities: string[];
  prefill: RunFormPrefill;
  /** Whether Muse can do the thinking now; the reasons say what to change when it cannot. */
  muse?: { ready: boolean; reasons: string[] };
  /** Music tracks in the library that may be a bed. Empty: the library has no music yet. */
  beds?: Array<{ id: string; title: string }>;
}

/** A Hermes-rendered style always reads "Hermes render (research only)" first, whatever its pack is named. */
function researchLabel(t: RunFormTemplate): string {
  if (!t.research) return t.label;
  return t.label === HERMES_RENDER_LABEL ? HERMES_RENDER_LABEL : `${HERMES_RENDER_LABEL}: ${t.label}`;
}

const KOKORO: Record<string, { tone: "ok" | "warn"; label: string }> = {
  kokoro: { tone: "ok", label: "Kokoro voice" },
  verify: { tone: "warn", label: "Kokoro: check first" },
  other: { tone: "warn", label: "Not in Kokoro" },
};

function themeFor(channel: RunFormChannel | undefined): string {
  return defaultThemeFor(channel?.category) || NO_THEME;
}

/**
 * The New video form. Every field is controlled and the form submits through onSubmit and a transition, not a form
 * action: React 19 resets a form after its action runs, which would clear the native selects.
 */
export function RunForm({ channels, templates: listed, trialTemplates = [], waiting = [], labTemplates = [], capabilities, prefill, muse: museThinking, beds = [] }: RunFormOptions) {
  const templates = [...listed, ...trialTemplates, ...labTemplates];
  const [state, dispatch] = useActionState(startRunAction, undefined);
  const [isPending, startTransition] = useTransition();
  // Sound: three answers, the same three the run config stores (sound.ts). Auto is the default bed.
  const [bedChoice, setBedChoice] = useState("auto");
  const [sfxMode, setSfxMode] = useState("sparse");
  const [ambience, setAmbience] = useState(true);
  const formRef = useRef<HTMLFormElement>(null);
  // Research styles that name a Hermes skill, by group ("Hermes research styles (from claude-animation-skills)").
  const plainTrials = trialTemplates.filter((t) => !t.group);
  const groups = [...new Set(trialTemplates.flatMap((t) => (t.group ? [t.group] : [])))].map((g) => ({ label: g, items: trialTemplates.filter((t) => t.group === g) }));
  const known = (id: string) => channels.some((c) => c.id === id);
  const [channelId, setChannelId] = useState(known(prefill.channelId) ? prefill.channelId : "");
  const channel = channels.find((c) => c.id === channelId);
  const [themeId, setThemeId] = useState(prefill.themeId || themeFor(channel));
  // Once the owner picks a theme, changing the channel no longer replaces it.
  const [themeTouched, setThemeTouched] = useState(Boolean(prefill.themeId));
  const [templateId, setTemplateId] = useState(templates.some((t) => t.id === prefill.templateId) ? prefill.templateId : "");
  const [format, setFormat] = useState<Format>(prefill.format);
  // The length is the owner's: the script is written to it. See docs/plans/2026-11-24-brief-and-duration.md.
  const [durationSec, setDurationSec] = useState<number>(prefill.durationSec ?? defaultDurationSec(prefill.format));
  const [language, setLanguage] = useState(prefill.language);
  const [purposes, setPurposes] = useState<string[]>(prefill.purposes);
  const [subtitles, setSubtitles] = useState<string[]>(prefill.subtitles);
  const [brief, setBrief] = useState(prefill.brief);
  const [maker, setMaker] = useState<"hermes" | "muse-produce" | "muse-steps">(museThinking?.ready ? "muse-produce" : "hermes");
  // Muse producing is meant to run on its own: it starts at "final video only". Hermes keeps every step, as before.
  const [review, setReview] = useState<ReviewMode>(museThinking?.ready ? "final" : "steps");
  const [reviewTouched, setReviewTouched] = useState(false);
  const [why, setWhy] = useState("");
  // "More options" starts open only when the form was filled in with something that is not the default (a saved plan).
  const [moreOpen] = useState(() => prefill.purposes.length > 0 || prefill.subtitles.length > 0 || prefill.language !== "en");
  const moreChanged = bedChoice !== "auto" || sfxMode !== "sparse" || !ambience || purposes.length > 0 || subtitles.length > 0 || language !== "en";
  const [suggested, setSuggested] = useState<Array<{ templateId: string; label: string; matched: string[] }> | null>(null);

  const template = templates.find((t) => t.id === templateId);
  const engine = template ? engineView(template.styleId, capabilities, template.engine) : null;
  const labTrial = Boolean(template?.lab && prefill.labTrialPackId && template.styleId === prefill.labTrialPackId);
  const muse = engine ? (MUSE[engine.muse] ?? MUSE.external) : null;
  const lang = LANGUAGE_BY_CODE[language];
  const kokoro = lang ? KOKORO[lang.tts] : undefined;

  function pickChannel(id: string) {
    setChannelId(id);
    if (!themeTouched) setThemeId(themeFor(channels.find((c) => c.id === id)));
  }
  function toggle(list: string[], set: (v: string[]) => void, value: string, on: boolean) {
    set(on ? [...list.filter((v) => v !== value), value] : list.filter((v) => v !== value));
  }
  function suggest() {
    const theme = themeId && themeId !== NO_THEME ? themeId : undefined;
    const byStyle = new Map(templates.filter((t) => t.formats.includes(format)).map((t) => [t.styleId, t]));
    setSuggested(
      suggestStyles(brief, format, theme, 10)
        .filter((s) => byStyle.has(s.style.id))
        .slice(0, 5)
        .map((s) => ({ templateId: byStyle.get(s.style.id)!.id, label: s.style.label, matched: s.matched })),
    );
  }
  function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    startTransition(() => dispatch(fd));
  }
  /** The chosen style's provenance: what it is, where it came from, what it needs. Read only — the select is the picker. */
  function styleDetail(t: RunFormTemplate) {
    return (
      <article className="space-y-1 rounded-lg border border-border p-3 text-sm" data-testid={`trial-style-${t.styleId}`}>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={t.trial ? "warn" : "ok"}>{t.trial ? TRIAL_BADGE : "Listed style"}</Badge>
          {t.research && (
            <Badge tone="warn">
              <span data-testid="hermes-render-label">{HERMES_RENDER_LABEL}</span>
            </Badge>
          )}
          {t.designed && (
            <Badge tone="warn">
              <span data-testid="html-design-label">{HTML_DESIGN_BADGE}</span>
            </Badge>
          )}
          <span className="min-w-0 break-words font-medium">
            {t.label}
            {t.version ? <span className="text-xs text-muted"> v{t.version}</span> : null}
          </span>
        </div>
        {(t.description || t.credit) && (
          <p className="break-words text-xs text-muted" data-testid="trial-style-about">
            {t.description}
            {t.credit ? <span data-testid="trial-style-credit"> {t.credit}.</span> : null}
          </p>
        )}
      </article>
    );
  }

  return (
    <form ref={formRef} onSubmit={onSubmit} className="space-y-5" data-testid="run-form">
      {state?.error && <Alert tone="danger">{state.error}</Alert>}
      {state?.ok && (
        <Alert tone="ok">
          <span className="break-words">{state.ok} </span>
          {state.runId && (
            <Link href={`/studio/runs/${state.runId}`} className="font-medium underline underline-offset-2" data-testid="run-started-link">
              Open the run
            </Link>
          )}
        </Alert>
      )}
      <input type="hidden" name="productionId" value={prefill.productionId} />
      <input type="hidden" name="labStudyId" value={prefill.labStudyId ?? ""} />
      <input type="hidden" name="labTrialPackId" value={labTrial ? (prefill.labTrialPackId ?? "") : ""} />

      <Field label="Channel" htmlFor="channelId">
        <Select id="channelId" name="channelId" value={channelId} onChange={(e) => pickChannel(e.target.value)} required>
          <option value="" disabled>
            Choose a channel
          </option>
          {channels.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
      </Field>
      {channel && (
        <div className="space-y-1.5 rounded-lg border border-border p-3 text-sm" data-testid="channel-context">
          <p>
            <span className="text-muted">Category: </span>
            {channel.categoryLabel || "not set"}
          </p>
          <p>
            <span className="text-muted">Autonomy: </span>
            {channel.autonomy}
          </p>
          <p className="break-words">
            <span className="text-muted">Plan: </span>
            {channel.plan || "No plan written yet. Hermes then works from the niche only."}
          </p>
          <p className="text-xs text-muted">
            Set on the{" "}
            <Link href={`/channels/${channel.id}`} className="text-accent underline-offset-2 hover:underline">
              channel page
            </Link>
            . Nothing here changes the channel.
          </p>
        </div>
      )}

      <Field label="What is the video about? (optional)" htmlFor="brief" hint="Leave it empty and Hermes picks ideas from the channel plan.">
        <Textarea id="brief" name="brief" rows={3} maxLength={MAX_BRIEF_CHARS} value={brief} onChange={(e) => setBrief(e.target.value)} placeholder="e.g. a lesser known myth, told as a mystery" />
      </Field>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Length" htmlFor="format" hint={`${VIDEO_FORMATS[format].label} · ${durationLabel(durationSec)}`}>
          <div className="space-y-2">
            <Select
              id="format"
              name="format"
              value={format}
              onChange={(e) => {
                const next: Format = e.target.value === "long" ? "long" : "short";
                setFormat(next);
                // A length the new format cannot be (or that is not on its step) is snapped instead of staying invalid.
                setDurationSec((d) => clampDuration(next, d));
              }}
            >
              <option value="short">Short</option>
              <option value="long">Long</option>
            </Select>
            {/* The stepper walks the whole range; the presets are the lengths a video is usually cut to. */}
            <div className="flex items-stretch gap-2" data-testid="duration-stepper">
              <Button
                type="button"
                variant="secondary"
                onClick={() => setDurationSec(stepDuration(format, durationSec, -1))}
                disabled={durationSec <= VIDEO_FORMATS[format].durationSec[0]}
                className="min-h-10 w-12 text-lg leading-none"
                aria-label="Shorter"
                data-testid="duration-shorter"
              >
                −
              </Button>
              <div className="flex min-h-10 flex-1 flex-wrap items-center justify-center gap-x-2 rounded-lg border border-border px-3 text-sm font-medium tabular-nums" aria-live="polite" data-testid="duration-value">
                {durationLabel(durationSec)}
                <span className="text-xs font-normal text-muted">{durationSec} s</span>
              </div>
              <Button
                type="button"
                variant="secondary"
                onClick={() => setDurationSec(stepDuration(format, durationSec, 1))}
                disabled={durationSec >= VIDEO_FORMATS[format].durationSec[1]}
                className="min-h-10 w-12 text-lg leading-none"
                aria-label="Longer"
                data-testid="duration-longer"
              >
                +
              </Button>
            </div>
            <div className="flex flex-wrap gap-1.5" data-testid="duration-chips" role="group" aria-label="Common lengths">
              {DURATION_CHOICES[format].map((sec) => (
                <Button
                  key={sec}
                  type="button"
                  variant={sec === durationSec ? "primary" : "secondary"}
                  onClick={() => setDurationSec(sec)}
                  className="min-h-9 px-3 py-1 text-xs"
                  aria-pressed={sec === durationSec}
                  aria-label={`${durationLabel(sec)} long`}
                >
                  {durationLabel(sec)}
                </Button>
              ))}
            </div>
            <input type="hidden" name="durationSec" value={durationSec} />
          </div>
        </Field>
        <Field label="Theme" htmlFor="themeId" hint="Starts as the channel category. A change here is for this video only.">
          <Select
            id="themeId"
            name="themeId"
            value={themeId}
            onChange={(e) => {
              setThemeId(e.target.value);
              setThemeTouched(true);
            }}
          >
            <option value={NO_THEME}>No theme</option>
            {THEMES.map((t) => (
              <option key={t.id} value={t.id}>
                {t.label}
                {channel && t.id === channel.category ? " (channel)" : ""}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="space-y-2">
        <Field
          label="Style"
          htmlFor="templateId"
          hint="One list: a worker-rendered style first, then research and lab trials. The chosen style's detail is under it."
        >
          <Select id="templateId" name="templateId" value={templateId} onChange={(e) => setTemplateId(e.target.value)} required>
            <option value="" disabled>
              {templates.length === 0 ? "No style is available yet" : "Choose a style"}
            </option>
            {listed.length > 0 && (
              <optgroup label="Listed styles">
                {listed.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                    {t.formats.includes(format) ? "" : " (not for this format)"}
                    {suggested?.some((sg) => sg.templateId === t.id) ? " · cocok" : ""}
                  </option>
                ))}
              </optgroup>
            )}
            {plainTrials.length > 0 && (
              <optgroup label={TRIAL_LABEL}>
                {plainTrials.map((t) => (
                  <option key={t.id} value={t.id}>
                    {researchLabel(t)} (trial)
                    {t.formats.includes(format) ? "" : " (not for this format)"}
                    {suggested?.some((sg) => sg.templateId === t.id) ? " · cocok" : ""}
                  </option>
                ))}
              </optgroup>
            )}
            {groups.map((g) => (
              <optgroup key={g.label} label={g.label}>
                {g.items.map((t) => (
                  <option key={t.id} value={t.id}>
                    {researchLabel(t)} (research trial)
                    {t.formats.includes(format) ? "" : " (not for this format)"}
                    {suggested?.some((sg) => sg.templateId === t.id) ? " · cocok" : ""}
                  </option>
                ))}
              </optgroup>
            ))}
            {labTemplates.length > 0 && (
              <optgroup label={LAB_TRIAL_BADGE}>
                {labTemplates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label} ({LAB_TRIAL_BADGE})
                    {t.formats.includes(format) ? "" : " (not for this format)"}
                    {suggested?.some((sg) => sg.templateId === t.id) ? " · cocok" : ""}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
        </Field>
        {prefill.labStudyId && (
          <p className="text-xs text-muted" data-testid="lab-study-link">
            Linked to a Template Lab study: this run is a trial whatever the style&apos;s status, and its result shows on the{" "}
            <Link href={`/studio/lab/${prefill.labStudyId}`} className="text-accent underline-offset-2 hover:underline">
              study page
            </Link>
            .
          </p>
        )}
        {/* The brief can mark the list, but it never renders a second one: pressing this adds · cocok to the options. */}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" onClick={suggest} disabled={!brief.trim()} className="min-h-11">
            Suggest from brief
          </Button>
          <span className="text-xs text-muted">With a brief, marks the styles that fit it with · cocok in the list above.</span>
        </div>
        {/* ONE style, described. Before this block the same choice was offered four times (select, Trial rows, batch grid,
            suggestion buttons); docs/plans/2026-11-24-brief-and-duration.md section 5. */}
        <div className="space-y-2" data-testid="style-detail">
          {template ? (
            styleDetail(template)
          ) : (
            <p className="text-xs text-muted">Choose a style to see what it is, where it came from, and what it needs.</p>
          )}
          {labTrial ? (
            <Alert tone="warn">
              <span data-testid="lab-trial-note">
                {LAB_TRIAL_BADGE}: research only, never published. The pack is not at Trial yet, so this run&apos;s result is recorded on Styles apart from the
                pack&apos;s promotion counts.
              </span>
            </Alert>
          ) : (
            template?.trial && (
              <Alert tone="warn">
                <span data-testid="trial-style-note">
                  {TRIAL_BADGE}: research only, not for publishing. The run is marked as a trial and its result is recorded for the style&apos;s curation.
                </span>
              </Alert>
            )
          )}
          {listed.length === 0 && (
            <p className="text-xs text-muted" data-testid="no-listed-styles">
              No style is Listed yet. Styles become Listed in the styles repository after their trials pass and the owner approves them.
            </p>
          )}
          {waiting.length > 0 && (
            <p className="text-xs text-muted" data-testid="waiting-styles">
              Waiting for a worker that reports the pack (or for Hermes): {waiting.join("; ")}. Workers 0.9.0 and later install packs with their signed updates.
            </p>
          )}
          {suggested && (
            <p className="text-xs text-muted" data-testid="style-suggestions">
              {suggested.length === 0
                ? "No style matches that brief for this format. Add detail or pick one from the list."
                : `${suggested.length} style${suggested.length === 1 ? "" : "s"} match the brief and are marked · cocok in the list.`}
            </p>
          )}
        </div>
        {engine && muse && (
          <div className="flex flex-wrap items-center gap-2 text-xs" data-testid="engine-info">
            <span className="text-muted">Engine: {engine.label}</span>
            <Badge tone={muse.tone}>{muse.label}</Badge>
            {engine.worker === "yes" && <Badge tone="ok">A worker reports {engine.capability}</Badge>}
            {engine.worker === "no" && <Badge tone="warn">No worker reports {engine.capability} yet</Badge>}
            {engine.worker === "external" && <Badge>Not run by a worker</Badge>}
            {template?.environment && (
              <span data-testid="engine-environment">
                <Badge tone={template.environment.state === "ready" ? "ok" : template.environment.state === "failed" ? "danger" : "warn"}>{template.environment.text}</Badge>
              </span>
            )}
          </div>
        )}
        {template?.workflow && (
          <p className="break-words text-xs text-muted" data-testid="workflow-info">
            Workflow: {template.workflow}
          </p>
        )}
      </div>

      {/* The two choices that change who does the work and what you must look at come first. Everything below them has a
          sensible default, so it sits in one closed section. Closed content is still in the form: it is submitted as usual. */}
      <fieldset className="space-y-2 rounded-lg border border-border p-3 text-sm" data-testid="maker">
        <legend className="px-1 font-medium">Who makes the video</legend>
        {(
          [
            { id: "hermes", label: "Hermes", hint: "Hermes writes each step on the portal.", needsMuse: false },
            { id: "muse-produce", label: "Muse produces the video (recommended)", hint: "One Muse worker decides the idea, writes the narration and makes the page, from the channel plan and this brief, checks its own work by measuring it, and remembers what it learned for the next video. Page styles only.", needsMuse: true },
            { id: "muse-steps", label: "Muse, step by step", hint: "Each step goes to a Muse worker as its own task (the older route).", needsMuse: true },
          ] as const
        ).map((m) => {
          const off = m.needsMuse && !museThinking?.ready;
          return (
            <label key={m.id} className={`flex min-h-11 items-start gap-2 ${off ? "opacity-60" : ""}`}>
              <input
                type="radio"
                name="maker"
                value={m.id}
                checked={maker === m.id}
                disabled={off}
                onChange={() => {
                  setMaker(m.id);
                  if (!reviewTouched) setReview(m.id === "muse-produce" ? "final" : "steps");
                }}
                className="mt-1 size-4 shrink-0 accent-[var(--vs-accent)]"
                data-testid={`maker-${m.id}`}
              />
              <span className="min-w-0">
                <span className="block font-medium">{m.label}</span>
                <span className="block text-xs text-muted">{m.hint}</span>
              </span>
            </label>
          );
        })}
        {museThinking && !museThinking.ready && (
          <ul className="list-disc space-y-0.5 pl-6 text-xs text-muted" data-testid="muse-thinking-reasons">
            {museThinking.reasons.map((r) => (
              <li key={r} className="break-words">
                {r}
              </li>
            ))}
          </ul>
        )}
        {maker === "muse-produce" && (
          <Field label="Why should this video exist? (optional)" htmlFor="why" hint="What the viewer should feel or know at the end. Muse works from this and the channel plan in the channel's settings.">
            <Textarea id="why" name="why" rows={3} maxLength={MAX_BRIEF_CHARS} value={why} onChange={(e) => setWhy(e.target.value)} placeholder="e.g. most people think this myth is about greed; it is about grief, and they should leave knowing why" />
          </Field>
        )}
      </fieldset>

      <fieldset className="space-y-2 rounded-lg border border-border p-3 text-sm" data-testid="review-mode">
        <legend className="px-1 font-medium">What do you review?</legend>
        {REVIEW_MODES.map((r) => (
          <label key={r} className="flex min-h-11 items-start gap-2">
            <input type="radio" name="review" value={r} checked={review === r} onChange={() => {
                setReview(r);
                setReviewTouched(true);
              }} className="mt-1 size-4 shrink-0 accent-[var(--vs-accent)]" data-testid={`review-${r}`} />
            <span className="min-w-0">
              <span className="block font-medium">{REVIEW_MODE_LABEL[r]}</span>
              <span className="block text-xs text-muted">{REVIEW_MODE_HINT[r]}</span>
            </span>
          </label>
        ))}
        <p className="text-xs text-muted">In every mode a step that fails its checks is redone automatically, and you are asked only if it keeps failing.</p>
      </fieldset>

      <details className="rounded-lg border border-border" data-testid="more-options" open={moreOpen}>
        <summary className="flex min-h-11 cursor-pointer items-center justify-between gap-2 px-3 py-2 text-sm font-medium">
          <span>
            More options
            <span className="block text-xs font-normal text-muted">Sound, purpose, narration language, subtitles. The defaults suit most videos.</span>
          </span>
          {moreChanged && <Badge tone="info">Changed</Badge>}
        </summary>
        <div className="space-y-5 border-t border-border p-3">
        <fieldset className="space-y-3" data-testid="sound">
          <legend className="text-sm font-medium">Sound</legend>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Music bed" htmlFor="bedChoice" hint="Ducked 4:1 under the voice, so both are heard. Mastered to −14 LUFS.">
              <Select id="bedChoice" name="bedChoice" value={bedChoice} onChange={(e) => setBedChoice(e.target.value)}>
                <option value="auto">Auto from the library</option>
                <option value="none">No music</option>
                {beds.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.title}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Sound effects" htmlFor="sfxMode" hint="Accents sit on shot changes, never closer than three seconds.">
              <Select id="sfxMode" name="sfxMode" value={sfxMode} onChange={(e) => setSfxMode(e.target.value)}>
                {SFX_MODES.map((m) => (
                  <option key={m} value={m}>
                    {SFX_MODE_LABEL[m]}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <label className="flex min-h-11 items-start gap-2 rounded-lg border border-border p-2.5 text-sm">
            <input
              type="checkbox"
              name="ambience"
              checked={ambience}
              onChange={(e) => setAmbience(e.target.checked)}
              className="mt-1 size-4 shrink-0 accent-[var(--vs-accent)]"
            />
            <span className="min-w-0">
              <span className="font-medium">Ambience between beats</span>
              <span className="block text-xs text-muted">Brown noise, 90–3200 Hz, 26 dB under the voice. Fills the gaps the narration leaves.</span>
            </span>
          </label>
          {beds.length === 0 && (
            <p className="text-xs text-muted" data-testid="no-music-yet">
              The library has no music track yet, so &ldquo;Auto&rdquo; will produce no bed and the run will say why. Add a track on Assets, or let an agent
              find one.
            </p>
          )}
        </fieldset>

        <fieldset className="space-y-2">
          <legend className="text-sm font-medium">Purpose (optional)</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {PURPOSES.map((p) => (
              <label key={p.id} className="flex min-h-11 items-start gap-2 rounded-lg border border-border p-2.5 text-sm">
                <input
                  type="checkbox"
                  name="purposes"
                  value={p.id}
                  checked={purposes.includes(p.id)}
                  onChange={(e) => toggle(purposes, setPurposes, p.id, e.target.checked)}
                  className="mt-1 size-4 shrink-0 accent-[var(--vs-accent)]"
                />
                <span className="min-w-0">
                  <span className="font-medium">{p.label}</span>
                  <span className="block text-xs text-muted">{p.description}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Narration language" htmlFor="language" hint={lang?.ttsNote}>
            <Select
              id="language"
              name="language"
              value={language}
              onChange={(e) => {
                setLanguage(e.target.value);
                setSubtitles((s) => s.filter((c) => c !== e.target.value));
              }}
            >
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </Select>
            {kokoro && (
              <span className="mt-1.5 inline-block" data-testid="kokoro-flag">
                <Badge tone={kokoro.tone}>{kokoro.label}</Badge>
              </span>
            )}
          </Field>
          <fieldset className="min-w-0 space-y-2">
            <legend className="text-sm font-medium">Subtitles in (optional)</legend>
            <div className="grid max-h-40 grid-cols-2 gap-1.5 overflow-y-auto rounded-lg border border-border p-2 text-sm">
              {LANGUAGES.filter((l) => l.code !== language).map((l) => (
                <label key={l.code} className="flex min-w-0 items-center gap-2">
                  <input
                    type="checkbox"
                    name="subtitles"
                    value={l.code}
                    checked={subtitles.includes(l.code)}
                    onChange={(e) => toggle(subtitles, setSubtitles, l.code, e.target.checked)}
                    className="size-4 shrink-0 accent-[var(--vs-accent)]"
                  />
                  <span className="truncate">{l.label}</span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>

        </div>
      </details>

      <Button type="submit" variant="primary" className="min-h-12 w-full sm:w-auto" disabled={isPending} aria-busy={isPending}>
        {isPending ? "Starting…" : maker === "muse-produce" && museThinking?.ready ? "Start: Muse produces the video" : maker === "muse-steps" && museThinking?.ready ? "Start: Muse, step by step" : "Ask Hermes for ideas"}
      </Button>
    </form>
  );
}

export function HermesTest() {
  const [result, setResult] = useState<HermesTestState>(undefined);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-3">
      <Button
        type="button"
        className="min-h-12 w-full sm:w-auto"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setResult(await testHermesAction());
          })
        }
      >
        {pending ? "Testing…" : "Test Hermes JSON"}
      </Button>
      {result && (
        <Alert tone={result.ok ? "ok" : "danger"}>
          <span data-testid="hermes-test-result" className="break-words">
            {result.ok ? "Pass. " : "Fail. "}
            {result.detail}
          </span>
        </Alert>
      )}
    </div>
  );
}
