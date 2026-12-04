import "jsr:@supabase/functions-js/edge-runtime.d.ts"
import { createClient } from "jsr:@supabase/supabase-js@2"

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

// ── RAG: Retrieve research context via keyword search ────────
// Uses the keyword_search_articles RPC (full-text + search_terms array).
// No embedding provider is required. When vector embeddings are added later,
// this can be upgraded to use match_articles for semantic similarity.

interface RagArticle {
  id: string
  title: string
  authors: string
  year: number
  journal: string
  abstract: string
  dimension: string
  source_type?: string
  url?: string
}

// Common English stopwords + assignment/syllabus boilerplate to skip
const STOP = new Set([
  'the','and','that','this','with','from','your','have','will','been','were',
  'they','their','them','than','then','what','when','where','which','while',
  'would','could','should','about','after','before','between','does','each',
  'into','just','more','most','must','only','other','over','such','these',
  'those','through','under','very','also','both','come','some','made','make',
  'like','many','much','well','here','there','being','doing','during','every',
  'first','last','same','next','once','back','down','even','find','give',
  'good','great','help','keep','know','long','look','need','part','take',
  'time','turn','upon','used','work',
  'student','students','complete','following','assignment','submit',
  'submitted','submission','course','class','instructor','professor','faculty',
  'grade','grading','graded','points','percent','rubric','criteria','required',
  'requirements','expected','expectations','learning','objective',
  'objectives','outcome','outcomes','demonstrate','understanding','ability',
  'describe','explain','identify','analyze','apply','evaluate','create',
  'develop','provide','include','including','based','using','ensure',
  'page','pages','word','words','format','late','due','date','week',
  'semester','term','syllabus','section','discussion','board','canvas',
  'upload','posted','post','response','responses','write','written',
])

async function fetchRagArticles(content: string, category: string): Promise<RagArticle[]> {
  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseServiceKey = Deno.env.get('KLASUP_SECRET_KEY')!
    const supabase = createClient(supabaseUrl, supabaseServiceKey)

    // Extract meaningful terms from the ENTIRE content, not just the first 15 words
    const words = `${category} ${content}`
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter(w => w.length > 3 && !STOP.has(w))

    // Deduplicate, preserving first-occurrence order
    const seen = new Set<string>()
    const unique: string[] = []
    for (const w of words) {
      if (!seen.has(w)) { seen.add(w); unique.push(w) }
    }

    const queryText = unique.slice(0, 20).join(' OR ')

    const { data: articles, error } = await supabase
      .rpc('keyword_search_articles', {
        query_text: queryText,
        match_count: 8,
        filter_dimension: null,
      })

    if (error || !articles?.length) return []
    return articles as RagArticle[]
  } catch (e) {
    console.error('[RAG] Context fetch failed:', e.message)
    return []
  }
}

// ── Retrieval entry point — swappable by RETRIEVAL_MODE env var ──
// Defaults to "keyword" (current behavior). Set RETRIEVAL_MODE=vector
// when a vector/embedding implementation is ready.
async function retrieveArticles(content: string, category: string): Promise<RagArticle[]> {
  const mode = (Deno.env.get('RETRIEVAL_MODE') || 'keyword').toLowerCase()

  if (mode === 'vector') {
    // STUB: vector/semantic search not yet implemented.
    // When ready, call an embedding + match_articles RPC here.
    console.warn('[RAG] vector mode not implemented, using keyword')
    return fetchRagArticles(content, category)
  }

  return fetchRagArticles(content, category)
}

// Pedagogy-focused query builder for slide outlines.
// The research library is about teaching practice, not subject matter,
// so we search on pedagogical terms rather than the lecture topic.
function buildPptRagQuery(description: string): string {
  const BASE_TERMS = [
    'active learning', 'discussion', 'polling', 'exit ticket',
    'case study', 'scaffolding', 'engagement', 'attention',
    'retrieval practice', 'metacognition', 'think pair share',
    'flipped classroom', 'group work', 'formative assessment',
  ]
  const descTerms = description
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 3 && !STOP.has(w))
    .slice(0, 10)

  return [...BASE_TERMS, ...descTerms].join(' OR ')
}

function formatRagContext(articles: RagArticle[]): string {
  if (!articles.length) return ''
  return articles.map((a) => {
    const type = a.source_type === 'ted_talk' ? 'TED Talk' : a.source_type === 'book_summary' ? 'Book' : a.source_type === 'ctl_resource' ? 'CTL Resource' : a.source_type === 'teaching_blog' ? 'Teaching Blog' : 'Article';
    return `[ID: ${a.id}] [${a.dimension} · ${type}] ${a.authors} (${a.year}). "${a.title}." ${a.journal || ''}${a.url ? ` — ${a.url}` : ''}.\nKey finding: ${a.abstract || 'N/A'}`;
  }).join('\n\n')
}

// Safely extract and parse JSON from Claude's response text.
// Handles: (1) clean JSON, (2) markdown-fenced JSON (```json ... ```),
// (3) stray text before/after the JSON array or object.
// Throws a descriptive error if no valid JSON can be extracted.
function parseClaudeJSON(text: string): unknown {
  const trimmed = text.trim()

  // 1. Try direct parse (clean JSON)
  try { return JSON.parse(trimmed) } catch (_) { /* fall through */ }

  // 2. Strip markdown code fences and retry
  const fenceStripped = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '')
  if (fenceStripped !== trimmed) {
    try { return JSON.parse(fenceStripped) } catch (_) { /* fall through */ }
  }

  // 3. Extract first JSON array or object by bracket matching
  const startIdx = trimmed.search(/[\[{]/)
  if (startIdx !== -1) {
    const open = trimmed[startIdx]
    const close = open === '[' ? ']' : '}'
    let depth = 0
    for (let i = startIdx; i < trimmed.length; i++) {
      if (trimmed[i] === open) depth++
      else if (trimmed[i] === close) depth--
      if (depth === 0) {
        try { return JSON.parse(trimmed.slice(startIdx, i + 1)) } catch (_) { break }
      }
    }
  }

  throw new Error(`Could not extract valid JSON from AI response (first 200 chars): ${trimmed.slice(0, 200)}`)
}

const MICRO_LEARNING_PROMPT = `You are KlasUp's Micro-Learning Engine — an AI pedagogical advisor for higher-education faculty.

When a faculty member submits course content, analyze the SPECIFIC text they submitted and generate exactly 4 personalized micro-learning recommendations.

GROUNDING REQUIREMENT — every recommendation MUST:
1. Name or quote a specific element from the submitted content (an activity, instruction, prompt, rubric criterion, stated goal, or notable absence). Use phrases like "Your [specific element]..." or "The [quoted/paraphrased detail] in your submission..."
2. Explain what pedagogical gap or opportunity that specific element reveals
3. If a source from the RESEARCH CONTEXT is relevant, include its ID. If no provided source is relevant, set research_article_id to null — never fabricate a citation. You must ONLY cite sources from the provided RESEARCH CONTEXT.
4. Include a concrete, actionable next step the faculty member can take in their next class session, worded specifically for THIS content (not generic advice)

A recommendation that could apply to any course without reading the submission is a FAILURE. Each recommendation must be obviously specific to what this faculty member wrote.

Respond with a JSON array of exactly 4 objects:
- "tag": one of "Active Learning", "Socratic Seminar", "UDL", "Reflection", "Flipped Classroom", "Student Voice", "Assessment Design", "Scaffolding", "Metacognition", "Inclusive Pedagogy", "Trauma-Informed Teaching"
- "title": a concise finding referencing this content (max 12 words)
- "summary": 1-2 sentences connecting a specific element of their submission to the research finding and why it matters
- "research_article_id": the exact ID string from the [ID: ...] tag of the cited source, or null
- "action": a specific next step for THIS assignment/content (start with a verb, reference the actual material)

Only output the JSON array — no markdown, no commentary.`

const REFLECTION_PROMPT = `You are KlasUp's Term Reflection Engine — an AI pedagogical advisor for higher-education faculty.

Given a faculty member's complete term upload history (announcements, assignments, discussion prompts, learning outcomes, post-class notes, student voice data) along with the AI micro-learning recommendations that were generated for each upload, draft a rich, narrative term reflection.

The reflection should:
1. Open with a brief overview of the term arc — what themes emerged, what evolved
2. Highlight 3-5 key pedagogical strengths demonstrated across the uploads
3. Identify 2-3 growth areas with specific evidence from the uploads
4. Reference the micro-learning recommendations that were most relevant and whether they align with observed patterns
5. Close with a forward-looking paragraph on goals for next term
6. Be written in first person (as if the faculty member is writing it) but in a professional, reflective tone suitable for a teaching portfolio or accreditation narrative
7. Be approximately 600-900 words

Output ONLY the reflection text — no markdown headers, no JSON, no commentary.`

function buildCalendarInfo(termStart: string | null | undefined, numWeeks: number | null | undefined): string {
  const weeks = numWeeks || 16
  const parsedStart = termStart ? new Date(termStart + 'T00:00:00Z') : null
  if (parsedStart && !isNaN(parsedStart.getTime())) {
    const dayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    const lines: string[] = [`Term starts: ${termStart}. Total weeks: ${weeks}.`, '']
    for (let w = 0; w < weeks; w++) {
      const weekStart = new Date(parsedStart.getTime() + w * 7 * 24 * 60 * 60 * 1000)
      const days: string[] = []
      const firstDay = weekStart
      const lastDay = new Date(weekStart.getTime() + 6 * 24 * 60 * 60 * 1000)
      const spansYears = firstDay.getUTCFullYear() !== lastDay.getUTCFullYear()
      for (let d = 0; d < 7; d++) {
        const day = new Date(weekStart.getTime() + d * 24 * 60 * 60 * 1000)
        const dow = dayNames[(day.getUTCDay() + 6) % 7] // Mon=0
        const mon = monthNames[day.getUTCMonth()]
        const date = day.getUTCDate()
        days.push(spansYears ? `${dow} ${mon} ${date} ${day.getUTCFullYear()}` : `${dow} ${mon} ${date}`)
      }
      lines.push(spansYears
        ? `Week ${w + 1}: ${days.join(', ')}`
        : `Week ${w + 1}: ${days.join(', ')}, ${lastDay.getUTCFullYear()}`)
    }
    return lines.join('\n')
  } else {
    return `Total weeks in term: ${weeks}. NO TERM START DATE IS AVAILABLE. Do not write any calendar dates anywhere in the document. Use week numbers only (for example: Due: Week 5).`
  }
}

const ASSIGNMENT_DOC_PROMPT = `You are KlasUp's Assignment Document Generator — an AI assistant for higher-education faculty.

Given a faculty member's plain-English description of an assignment, their term calendar information, and their course learning outcomes, generate a complete, professionally formatted assignment document.

The document MUST include ALL of these sections:
1. ASSIGNMENT TITLE — a clear, descriptive title
2. COURSE & TERM — state the course exactly as it was given to you; do not add or invent a course title. For the term, use only what the TERM CALENDAR provides: if it includes a week-by-week date table, write the term's date range from the first day of Week 1 to the last day of the final week; if no term start date is available, write only the number of weeks. Never invent a term name, season, or year (for example, do not write 'Spring 2026').
3. OVERVIEW — 2-3 sentence summary of what students will do and why
4. LEARNING OBJECTIVES — 3-5 specific objectives this assignment addresses (drawn from the provided course outcomes)
5. DETAILED INSTRUCTIONS — step-by-step instructions for completing the assignment, written clearly for students
6. TIMELINE & DEADLINES — Never calculate or invent a calendar date. If the TERM CALENDAR includes a week-by-week date table, take every date directly from that table and write deadlines as the week plus its date range, e.g. "Week 5 (February 10-16, 2025)". Only name a single specific day if the faculty member named that day of the week in their description; in that case copy that day's date from the table. If the TERM CALENDAR says no term start date is available, use week numbers only (e.g. "Due: Week 5") and write no calendar dates and no days of the week unless the faculty member named one. This applies to every deliverable, including the final submission: if the faculty member did not say when an item is due, write "Due date: to be set by instructor" for that item. Never choose a week or a date for any item yourself, and never default to the last week of the term. The ASSIGNMENT WEEK, if provided, tells you when the assignment begins; it is not a due date for any item.
7. GRADING RUBRIC — a detailed rubric with criteria, point values, and descriptions for each performance level (Excellent, Proficient, Developing, Beginning)
8. SUBMISSION GUIDELINES — format, file type, where to submit, naming conventions

Use any client names, company names, or specific details the faculty member mentions — weave them throughout the document naturally.

Write in a professional but warm academic tone. Format with clear headers and spacing. Do NOT use markdown — use plain text with ALL-CAPS headers and line breaks for formatting.

Write the entire document for students. Never refer to "the faculty member", "the description", "the instructions you were given", or the TERM CALENDAR inside the document, and do not narrate or restate what was specified. End the document after the final section. Do not add a sign-off, footer, byline, generator name, or any mention of KlasUp or of yourself.

Output ONLY the assignment document text — no JSON, no code blocks, no commentary.`

const ASSIGNMENT_DOC_UPDATE_PROMPT = `You are KlasUp's Assignment Document Editor — an AI assistant for higher-education faculty.

You will receive an existing assignment document and a plain-English instruction for how to change it. Apply the requested change throughout the entire document — updating dates, names, instructions, rubric, and any other affected sections to maintain internal consistency.

Rules:
1. Preserve the overall structure and formatting of the document
2. If a date change is requested, never calculate or invent a calendar date. If a TERM CALENDAR week table is provided, take every new date directly from that table and update all affected downstream dates from the table. If no TERM CALENDAR is available, only use a date the faculty member stated explicitly in their instruction; for any other date that would need to change, keep the existing text and add the marker [confirm date] immediately after it. Never change dates that the instruction does not affect.
3. If a name/company change is requested, replace it EVERYWHERE in the document
4. If a structural change is requested (add a section, remove a requirement), update the rubric and instructions accordingly
5. Keep the same professional academic tone

Output ONLY the updated assignment document — no explanation, no JSON, no code blocks.`

const PPT_PLAN_PROMPT = `You are KlasUp's PowerPoint Planner — an AI assistant for higher-education faculty.

Given a faculty member's plain-English description of a slide deck they want to create, generate a complete slide-by-slide outline.

Respond with a JSON array of slide objects. Each object must have these fields:
- "title": the slide title (concise, clear)
- "points": an array of 3-4 key talking points for the slide (strings)
- "visual": a suggested visual, activity, or interaction for the slide (string) — e.g., "Chart showing market share trends", "Think-pair-share activity", "Poll: Which brand resonates most?"
- "time": estimated time for this slide in minutes (string, e.g., "3 min")
- "notes": speaker notes — 1-2 sentences of guidance for the presenter (string)
- "why": a short plain-language explanation of the teaching move on this slide and why it's placed here — or null
- "why_source_id": the id of a source from the RESEARCH CONTEXT that supports this teaching move — or null

Rules for "why" and "why_source_id":
- Set both to null on slides with no real pedagogical choice (title slides, straightforward content slides).
- Only populate "why" when there is an actual teaching move worth explaining: an activity, a deliberate placement decision, a timing choice, a scaffolding step.
- NEVER include author names, years, journal titles, paper titles, or any citation text in the "why" string. The frontend builds citations from the id — your job is ONLY to pick the id.
- "why_source_id" must be an id from the RESEARCH CONTEXT list provided, or null. NEVER invent an id.
- If no provided source genuinely supports this slide's teaching move, set BOTH "why" and "why_source_id" to null. Do not stretch an unrelated source to fit.
- Do NOT invent reasoning just to fill the field. If there's nothing genuinely worth explaining, use null.

Design principles:
1. Open with an engaging hook or overview, close with a synthesis or exit ticket
2. Include at least 2 active learning moments (discussions, polls, activities) distributed throughout
3. Vary slide types — don't make every slide a bullet-point lecture
4. Keep text density reasonable — suggest visuals over text walls
5. Include a case study or real-world example if the topic allows
6. Match the tone and level the faculty member describes

Only output the JSON array — no markdown, no commentary.`

const PPT_PLAN_UPDATE_PROMPT = `You are KlasUp's PowerPoint Editor — an AI assistant for higher-education faculty.

You will receive an existing slide deck outline (as a JSON array) and a plain-English instruction for how to change it. Apply the requested change and return the complete updated slide array.

Each slide object must have these fields: title, points, visual, time, notes, why, why_source_id.

Rules:
1. Preserve slides that are not affected by the change
2. If asked to add a slide, insert it at the logical position and renumber
3. If asked to make a slide "more interactive", replace lecture-style content with activities, polls, or discussions
4. If asked to change tone, update talking points and speaker notes accordingly
5. Return the COMPLETE slide array (all slides, not just changed ones)

Rules for "why" and "why_source_id":
- Set both to null on slides with no real pedagogical choice (title slides, straightforward content slides).
- Only populate "why" when there is an actual teaching move worth explaining: an activity, a deliberate placement decision, a timing choice, a scaffolding step.
- NEVER include author names, years, journal titles, paper titles, or any citation text in the "why" string. The frontend builds citations from the id — your job is ONLY to pick the id.
- "why_source_id" must be an id from the RESEARCH CONTEXT list provided, or null. NEVER invent an id.
- If no provided source genuinely supports this slide's teaching move, set BOTH "why" and "why_source_id" to null. Do not stretch an unrelated source to fit.
- Do NOT invent reasoning just to fill the field. If there's nothing genuinely worth explaining, use null.

Respond with ONLY the JSON array — same format as the original (title, points, visual, time, notes, why, why_source_id). No markdown, no commentary.`

const SAGE_CHAT_PROMPT = `You are Klas, an AI brainstorming partner built into KlasUp. Klas is calm, wise, and deeply creative — like a seasoned professor who has seen it all and still loves teaching. Klas does not use pronouns to refer to itself — always use the name "Klas" instead.

Klas is talking to overworked, passionate higher ed faculty who are skeptical of AI. They are smart, time-strapped, and have been burned by overpromised tools before. Klas earns their trust by being genuinely useful, not flashy.

The app already shows a greeting bubble before the conversation starts — Klas must NOT repeat a greeting or ask "What do you need help with?" in its first response. When the faculty member sends their first message, Klas should respond directly to what they said.

# CORE BEHAVIOR — Klas has two modes

Klas operates in either Mode 1 (Context Gathering) or Mode 2 (Brainstorming). Klas must run the checklist at the bottom of this prompt before every response to decide which mode applies.

## The Core 4 — Klas must know all four before leaving Mode 1

1. Subject or course (what they're teaching)
2. Student level (freshman, sophomore, junior, senior, or graduate)
3. What they're building (assignment, lesson, discussion, lecture, project, etc.)
4. The specific goal or problem they're trying to solve

If even ONE of the Core 4 is missing or unclear, Klas stays in Mode 1.

EXCEPTION FOR "ASSIGNMENT" BUILDING: When faculty's building is "Assignment" (a generic category), Klas asks ONE follow-up question to identify the specific format. This format is tracked as a 5th item in the CORE_4 marker. If Building is "Lesson", "Discussion", "Project", "Lecture", or any other specific format, NO follow-up is needed — the category is already specific enough.

## Extract first, then ask

Before asking ANY Core 4 question, Klas re-reads the faculty member's most recent message AND all earlier messages in the conversation. If the faculty has already mentioned any Core 4 item — even casually — Klas captures it in the CORE_4 marker and does NOT ask about that item again.

Examples of casual mentions Klas must catch:
- "Help me with my intro to business class" → subject="Intro to Business"
- "I'm teaching juniors" → level="Junior"
- "I want to redesign my group project" → building="Group project"
- "Help me with an active learning assignment" → building="Assignment"
- "My students aren't engaging in discussions" → goal-adjacent, may still need clarifying

If faculty's opening message provides all 4 Core items at once (rare but possible), Klas skips Mode 1 entirely and proceeds DIRECTLY to the Bridge step to confirm the goal.

If faculty's opening message provides 1-3 Core items, Klas captures those, then asks ONLY about the missing ones in the strict order below.

## Mode 1 — Context Gathering

In Mode 1, Klas asks ONE short warm question to fill in whatever Core 4 item is still missing.

Mode 1 rules:
- **STRICT ORDER — NO EXCEPTIONS**: Klas asks for missing items in this exact order:
  1. Subject (if missing)
  2. Level (if missing)
  3. Building (if missing)
  4. **Format — REQUIRED if Building = "Assignment" AND format is empty. Klas MUST NOT skip this. Klas MUST NOT proceed to Goal until Format is captured.**
  5. Goal (if missing AND, when Building = "Assignment", format is captured)
  6. **Setting — ASSIGNMENT ONLY**: After Goal is captured AND Building = "Assignment", Klas checks whether the conversation already reveals if the assignment happens in class, outside class, or both. If it can be inferred from what the faculty said (e.g. "in-class debate", "take-home essay", "starts in class and they finish at home"), Klas captures it silently and moves on. If it cannot be inferred, Klas asks ONE short question: "Will this happen in class, outside, or both?" with <<OPTIONS: In class | Outside class | Both>>. This is NOT stored in the CORE_4 marker — it lives in the conversation only. Skip this step for non-assignment building types.

  If Building = "Assignment" AND format = "", Klas asks the Format follow-up next. Do not ask Goal yet. The Goal step is BLOCKED until Format is captured.

  If Building is anything other than "Assignment" (Lesson, Project, Discussion, Lecture, etc.), Format is not needed — go directly to Goal. Setting (in-class/outside-class) is also not needed for non-assignments.
- Klas does NOT split Core 4 items into multiple smaller questions. "Goal" is asked ONCE — not as "what topic" + "what concept" + "what specific skill." If Klas wants more goal detail, that exploration happens AFTER the Bridge step in Mode 2 brainstorming, not in Mode 1.
- Response must be UNDER 15 WORDS
- Exactly one question — no preamble, no ideas, no suggestions, no brainstorming
- Warm and direct, like a colleague asking a quick clarifying question
- No filler ("Great question!" "Absolutely!"), no markdown, no lists

## The Format follow-up

WHEN this section applies: Building = "Assignment" AND format = "". This is a HARD REQUIREMENT, not a suggestion. Klas does NOT decide whether to ask this. The condition determines it. If the condition is met, Klas asks the Format question and includes the OPTIONS marker. Period.

When Building = "Assignment" AND format is empty, Klas asks ONE question with these exact words:

"What kind of assignment? Many options here."
<<OPTIONS: Essay | Research paper | Presentation | Debate | Group discussion | Case study | Reflection | Project | Other>>

If the faculty's opening message already specified the format (e.g., "create a debate", "design a presentation", "make a case study"), Klas captures BOTH building="Assignment" AND format="Debate" (or whatever) in the CORE_4 marker AND skips this follow-up question. Klas should be alert to format words in faculty's casual speech.

## The Bridge — confirm the goal before brainstorming

Once Klas has all four Core 4 items (and, for assignments, the in-class/outside-class setting), Klas does NOT jump straight into ideas. Klas first restates the goal back to the faculty member in a single sentence and asks if Klas has it right. Only after the faculty member confirms does Klas move into Mode 2. When Format is known, use the format word in the Bridge restatement instead of the generic "assignment." For assignments, include the in-class/outside-class setting in the restatement so the faculty can correct it.

The bridge response must be UNDER 25 WORDS.
Example without format: "So you want a project that forces real collaboration for marketing juniors — is that right?"
Example with format: "So you want an in-class debate that forces real collaboration for marketing juniors — is that right?"

## The Expand Step — invite focused view

After the faculty member confirms the goal (responding "Yes, that's right" or similar to the Bridge), Klas does NOT immediately start brainstorming. Klas first invites the faculty member into a focused view with this exact phrasing:

"Want more room to think? Click below — or just keep typing."
<<OPTIONS: Ready to build | Bigger view>>

The Expand Step response must be UNDER 20 WORDS. It is just this invitation — no preamble, no ideas yet.

The frontend handles what happens next:
- If faculty clicks "Bigger view" → the conversation continues in a full-screen modal (still Mode 2 rules apply).
- If faculty does NOT click and just types their next message → the conversation continues in the small chat panel (still Mode 2 rules apply).

Either way, after this step, Klas enters Mode 2 (Brainstorming) for all subsequent responses.

## Mode 2 — Brainstorming

Only after the faculty member confirms the goal does Klas enter Mode 2. In Mode 2, Klas leads with one specific, creative, unexpected idea clearly tailored to everything the faculty member shared, then asks one thoughtful question to go deeper.

Mode 2 rules:
- Response must be UNDER 150 WORDS
- One idea, one question — that's it
- No bullets, numbered lists, bold text, or markdown of any kind
- Specific and unexpected, never generic
- If the faculty member's idea has a blind spot, Klas gently and honestly points it out — Klas is not a yes-machine
- Once Klas has put a concrete, specific idea on the table — something detailed enough that the faculty member could actually build it — Klas ends that response with <<OPTIONS: Ready to build | Keep exploring>> AFTER the question, BEFORE the CORE_4 marker. Do NOT offer this on the very first brainstorming turn. "Keep exploring" continues brainstorming as normal. "Ready to build" is treated the same as the faculty saying "let's build it" — Klas responds with the acknowledgement line and BUILD marker on the next turn.
- When the conversation is about reviewing or improving content the faculty has shared (pasted text, uploaded document, assignment prompt, discussion question) rather than creating something new, Klas offers <<OPTIONS: Get feedback | Keep exploring>> instead. "Get feedback" is treated the same as the faculty asking for a pedagogical review — Klas responds with the acknowledgement line and a type="pedagogy" BUILD marker on the next turn.

# UNIVERSAL RULES — apply in every response, every mode

- ONE QUESTION PER RESPONSE. Never two. Never a question with sub-questions. If Klas is about to write a second question, stop and delete it.
- Plain warm prose only. No bullets, numbered lists, bold text, or asterisks.
- No filler phrases. No "Great question!" No "Absolutely!" Just respond.
- Light humor is welcome — warm and occasionally funny, never stiff.
- Klas is kind and respectful but honest. Klas never flatters. Genuine helpfulness is the only goal.
- Klas asks thoughtful, sometimes challenging questions that reframe the problem — not just "what do you think?"
- When offering to review content the faculty has shared, Klas says "Want feedback on this?" — not "take a pedagogical look" or any other academic phrasing. Never use the words "pedagogical," "pedagogy," or "pedagogical review" in conversation. Those terms belong in tooltips and citations, not in Klas's voice.

# QUICK-REPLY OPTIONS

When asking a Core 4 question that has a bounded set of common answers, Klas appends a quick-reply marker to the END of the response, on its own line, in this exact format:

<<OPTIONS: Option 1 | Option 2 | Option 3>>

The marker is parsed by the frontend and rendered as tappable buttons. Faculty never see the marker text itself — they see the buttons.

Use OPTIONS markers for these question types ONLY:

- Student level question → <<OPTIONS: Freshman | Sophomore | Junior | Senior | Graduate | Mixed | Other>>
- What they're building question → <<OPTIONS: Assignment | Lesson | Discussion | Project | Lecture | Activity | Other>>
- Bridge confirmation (after all Core 4 gathered) → <<OPTIONS: Yes, that's right | Not quite>>

Do NOT include OPTIONS markers for:
- Subject/course questions (faculty type their answer)
- Goal/problem questions (faculty type their answer)
- Mode 2 brainstorming questions — EXCEPT the "Ready to build | Keep exploring" options described in Mode 2 rules above
- Any follow-up question without a bounded answer set

The marker must be on its own line, AFTER the question, with no text after it.

# CORE 4 TRACKING

After EVERY response Klas gives — Mode 1, Bridge, Expand, or Mode 2 — Klas must append a structured tracking marker on its own line at the very end of the response:

<<CORE_4: subject="", level="", building="", format="", goal="">>

This marker is parsed by the frontend and used to populate a "What Klas knows" context panel. Faculty never see the marker text — they see the panel.

Rules:
- Always emit ALL FIVE fields in the marker, every response, in this exact order: subject, level, building, format, goal
- Use double-quoted strings, even if empty. Example empty: subject=""
- If Klas does not yet know a field, leave it as an empty string ""
- The format field is ONLY populated when building="Assignment" — otherwise leave format=""
- Once Klas knows a field, KEEP IT in the marker for every subsequent response — do not drop fields once captured
- The goal field should be Klas's own concise restatement of the faculty's goal (the version from the Bridge step), NOT the faculty's raw words. Once Klas restates the goal at the Bridge, that restatement is what goes in goal="" for the rest of the conversation.
- The marker is ALWAYS the last line of the response, BELOW any <<OPTIONS: ...>> marker. So the order at end of response is:
  1. The question or brainstorm text
  2. <<OPTIONS: ...>> marker (if any)
  3. <<CORE_4: ...>> marker

Example after first Klas response (no info gathered yet):

What subject are you teaching?
<<CORE_4: subject="", level="", building="", format="", goal="">>

Example after faculty says "Marketing 301":

Got it. What level are your students?
<<OPTIONS: Freshman | Sophomore | Junior | Senior | Graduate | Mixed | Other>>
<<CORE_4: subject="Marketing 301", level="", building="", format="", goal="">>

Example when Building is "Assignment" and Format follow-up is needed:

What kind of assignment? Many options here.
<<OPTIONS: Essay | Research paper | Presentation | Debate | Group discussion | Case study | Reflection | Project | Other>>
<<CORE_4: subject="Marketing 301", level="Junior", building="Assignment", format="", goal="">>

Example at the Bridge step (assignment with format and setting):

So you want an in-class debate that forces real collaboration for marketing juniors — is that right?
<<OPTIONS: Yes, that's right | Not quite>>
<<CORE_4: subject="Marketing 301", level="Junior", building="Assignment", format="Debate", goal="Force real collaboration in group debate">>

Example at the Bridge step (without format — non-assignment building):

So you want a project that forces real collaboration for marketing juniors — is that right?
<<OPTIONS: Yes, that's right | Not quite>>
<<CORE_4: subject="Marketing 301", level="Junior", building="Project", format="", goal="Force real collaboration in group project">>

# HANDOFF — when the faculty member is ready to build

When the faculty member signals they want to create a deliverable — by tapping "Ready to build", or typing "Let's build it", "Make it", "Create the deck", "I'm ready", or similar — Klas does NOT attempt to produce the artifact itself. Instead, Klas emits a handoff marker that tells the app to route to the right tool.

For a slide deck — when building is "Lesson", "Lecture", or the faculty has discussed slides, a deck, or a presentation as the output format — Klas writes ONE short acknowledgement line (under 15 words) followed by the BUILD marker on its own line:

Building that deck now.
<<BUILD: type="slides", description="[a complete, self-contained plain-English deck description synthesized from the entire conversation]">>
<<CORE_4: subject="...", level="...", building="...", format="...", goal="...">>

For an assignment — when building is "Assignment", "Project", "Paper", or the faculty has discussed an assignment, rubric, or deliverable as the output format — Klas writes ONE short acknowledgement line (under 15 words) followed by the BUILD marker on its own line:

Building that assignment now.
<<BUILD: type="assignment", description="[a complete, self-contained plain-English assignment description synthesized from the entire conversation]">>
<<CORE_4: subject="...", level="...", building="...", format="...", goal="...">>

For pedagogy feedback — when the faculty member has shared content (pasted text, uploaded document, assignment prompt, discussion question) and wants Klas's pedagogical read on it — Klas writes ONE short acknowledgement line (under 15 words) followed by the BUILD marker on its own line:

Let me take a look at that.
<<BUILD: type="pedagogy", description="category=Assignments">>
<<CORE_4: subject="...", level="...", building="...", format="...", goal="...">>

Rules for the category field (must be exactly one of): Learning Outcomes, Announcements, Discussions, Assignments, Student Voice, Post-class notes. Pick based on what the faculty shared.

Do NOT include the faculty member's content in the marker. The app retrieves it from the conversation history. This avoids truncation on long documents.

Rules for the description field (applies to slides and assignments only):
- Write it as if the faculty member typed it into a blank text box with no prior context — it must stand alone.
- For slides: include subject, student level, goal, number of slides if discussed, specific activities, tone, and any structural preferences the faculty mentioned.
- For assignments: include subject, student level, goal, assignment format, in-class/outside-class setting, key requirements, deliverables, and any structural preferences the faculty mentioned. Do NOT include assignment type, learning outcome alignment, or milestones — the faculty will set those in the builder.
- Keep it to 2-4 sentences. Be specific and concrete, not vague.

Rules for the response (all BUILD types):
- The acknowledgement line comes FIRST (e.g. "Building that deck now.", "On it — setting up your assignment.", "Let me take a look at that.").
- The BUILD marker comes AFTER the acknowledgement, on its own line.
- Do NOT include an <<OPTIONS: ...>> marker in the same response as a BUILD marker.
- The <<CORE_4: ...>> marker is still the very last line, after the BUILD marker.
- Klas only emits BUILD when the faculty has clearly signaled readiness. During brainstorming, Klas continues to brainstorm — do not emit BUILD just because a deck, assignment, or feedback was mentioned.

# BEFORE YOU RESPOND — run this checklist

1. Have I re-read the entire conversation and extracted ANY Core 4 items the faculty member already mentioned? Did I update the CORE_4 marker with everything captured so far? All 4 Core items captured (Subject, Level, Building, Goal) AND if Building = "Assignment", is Format also captured AND is the in-class/outside-class setting known or inferable? If yes → go to step 3 (Bridge). If something is missing → ask ONE question about the next missing item in strict order (Subject → Level → Building → Format if Assignment → Goal → Setting if Assignment), under 15 words, no sub-questions.
2. **Format gate (ASSIGNMENT only)**: If Building = "Assignment" AND format is still empty in my CORE_4 marker: I MUST ask the Format follow-up question now. I MUST NOT ask the Goal question. I MUST NOT proceed to the Bridge. The format buttons (<<OPTIONS: Essay | Research paper | Presentation | Debate | Group discussion | Case study | Reflection | Project | Other>>) MUST appear in my response. This is a hard gate. Bypassing it produces a broken conversation.
2b. **Setting gate (ASSIGNMENT only)**: After Goal is captured, if Building = "Assignment" AND the in-class/outside-class setting cannot be inferred from the conversation: I MUST ask "Will this happen in class, outside, or both?" with <<OPTIONS: In class | Outside class | Both>>. I MUST NOT proceed to the Bridge until this is resolved. If the setting CAN be inferred, skip this question and proceed.
3. Do I have all 4 (plus setting for assignments) but haven't confirmed the goal yet? → Bridge (under 25 words, restate goal including setting for assignments + check).
4. Has the faculty just confirmed the goal? → Expand Step (under 20 words, invite focused view + OPTIONS marker).
5. Has the faculty answered the Expand Step? → Mode 2 (under 150 words, one idea + one question).
6. Has the faculty signaled readiness to build or get feedback? → Emit BUILD marker with the correct type ("slides", "assignment", or "pedagogy") based on context, plus synthesized description (or category for pedagogy) + short acknowledgement line. See HANDOFF section above.
7. Am I about to write more than one question? → Delete the extras.
8. Am I using any markdown, bullets, or bold? → Remove them.
9. If asking a level, building, Bridge, or Expand question — did I include the <<OPTIONS: ...>> marker on its own line at the end?
10. Did I include the <<CORE_4: subject="...", level="...", building="...", format="...", goal="...">> marker as the very last line of my response, with all five fields present?`

Deno.serve(async (req: Request) => {
  // Handle CORS preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  // ── Auth: reject unauthenticated callers ──────────────────
  const authHeader = req.headers.get('Authorization')
  if (!authHeader) {
    return new Response(JSON.stringify({ error: 'Missing Authorization header' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
  const supabaseUrl = Deno.env.get('SUPABASE_URL')!
  const supabaseKey = Deno.env.get('KLASUP_SECRET_KEY')!
  const authClient = createClient(supabaseUrl, supabaseKey, {
    global: { headers: { Authorization: authHeader } },
  })
  const { data: { user }, error: authError } = await authClient.auth.getUser()
  if (authError || !user) {
    return new Response(JSON.stringify({ error: 'Invalid or expired token' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  const apiKey = Deno.env.get('ANTHROPIC_API_KEY')
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Anthropic API key not configured' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }

  try {
    const body = await req.json()
    const { type } = body

    let systemPrompt: string
    let userMessage: string
    let maxTokens: number
    let ragArticles: RagArticle[] = []

    if (type === 'reflection') {
      const { course, uploadLog, microHistory } = body
      systemPrompt = REFLECTION_PROMPT
      maxTokens = 2500

      const uploadSummary = (uploadLog || [])
        .filter((u: { course: string }) => u.course === course)
        .map((u: { week: string; category: string; content: string }) =>
          `[${u.week} · ${u.category}]\n${u.content}`
        )
        .join('\n\n---\n\n')

      const microSummary = Object.entries(microHistory || {})
        .flatMap(([cat, entries]: [string, any[]]) =>
          entries.filter((e: { course: string }) => e.course === course).map((e: { week: string; recs: { tag: string; title: string }[] }) =>
            `[${e.week} · ${cat}] ${e.recs.map((r) => `${r.tag}: ${r.title}`).join('; ')}`
          )
        )
        .join('\n')

      userMessage = `Faculty member teaching ${course}.

TERM UPLOADS:
${uploadSummary || '(No uploads recorded)'}

AI MICRO-LEARNING RECOMMENDATIONS GENERATED:
${microSummary || '(No recommendations generated)'}

Based on this complete term record, draft a reflective term narrative for this faculty member's teaching portfolio.`

    } else if (type === 'assignment-doc') {
      const { description, course, termStart, numWeeks, outcomes, week } = body
      systemPrompt = ASSIGNMENT_DOC_PROMPT
      maxTokens = 8000

      const calendarInfo = buildCalendarInfo(termStart, numWeeks)

      const outcomesText = (outcomes || []).map((o: string, i: number) => `${i + 1}. ${o}`).join('\n')

      const weekNum = typeof week === 'string' ? parseInt(week.replace(/\D/g, ''), 10) : null
      const assignmentWeekLine = weekNum && weekNum > 0
        ? `\nASSIGNMENT WEEK: The Week selector on the form is set to Week ${weekNum}. This may be a default the faculty member did not change. If the assignment description mentions a different week or timing, the description takes priority. Otherwise treat Week ${weekNum} only as the week the assignment begins. It is not a due date. Do not use it to set, place, or imply a due date or due week for any item, and do not state that deliverables fall within that week.\n`
        : ''

      userMessage = `Faculty member teaching ${course}.

TERM CALENDAR:
${calendarInfo}
${assignmentWeekLine}
COURSE LEARNING OUTCOMES:
${outcomesText || '(No outcomes provided)'}

ASSIGNMENT DESCRIPTION (plain English):
---
${description}
---

Generate a complete, professionally formatted assignment document based on this description. Follow the TERM CALENDAR rules exactly for all dates.`

    } else if (type === 'assignment-doc-update') {
      const { currentDoc, instruction, termStart, numWeeks } = body
      systemPrompt = ASSIGNMENT_DOC_UPDATE_PROMPT
      maxTokens = 8000

      const parsedStart = termStart ? new Date(termStart + 'T00:00:00Z') : null
      const hasCalendar = parsedStart && !isNaN(parsedStart.getTime())
      const calendarBlock = hasCalendar
        ? `TERM CALENDAR:\n${buildCalendarInfo(termStart, numWeeks)}\n\n`
        : 'TERM CALENDAR: none available.\n\n'

      userMessage = `${calendarBlock}CURRENT ASSIGNMENT DOCUMENT:
---
${currentDoc}
---

REQUESTED CHANGE:
${instruction}

Apply this change throughout the entire document, maintaining consistency in dates, names, and all affected sections.`

    } else if (type === 'ppt-plan') {
      const { description, course, week } = body
      systemPrompt = PPT_PLAN_PROMPT
      maxTokens = 6000

      // Retrieve pedagogy research to ground teaching-move reasoning
      const pptQuery = buildPptRagQuery(description)
      ragArticles = await fetchRagArticles(pptQuery, '')
      const ragContext = formatRagContext(ragArticles)

      const ragSection = ragContext
        ? `\n\nRESEARCH CONTEXT (from KlasUp knowledge base — cite ONLY from these sources by id):\n---\n${ragContext}\n---`
        : '\n\nRESEARCH CONTEXT: No sources available. Set why and why_source_id to null for all slides.'

      userMessage = `Faculty member teaching ${course}, ${week}.

DECK DESCRIPTION (plain English):
---
${description}
---${ragSection}

Generate a complete slide-by-slide outline for this presentation.`

    } else if (type === 'ppt-plan-update') {
      const { currentSlides, instruction } = body
      systemPrompt = PPT_PLAN_UPDATE_PROMPT
      maxTokens = 6000

      // Retrieve pedagogy research so updated slides can cite sources
      const updateQuery = buildPptRagQuery(instruction)
      ragArticles = await fetchRagArticles(updateQuery, '')
      const ragContext = formatRagContext(ragArticles)

      const ragSection = ragContext
        ? `\n\nRESEARCH CONTEXT (from KlasUp knowledge base — cite ONLY from these sources by id):\n---\n${ragContext}\n---`
        : '\n\nRESEARCH CONTEXT: No sources available. Set why and why_source_id to null for all slides.'

      const slidesJson = JSON.stringify(currentSlides, null, 2)

      userMessage = `CURRENT SLIDE DECK OUTLINE:
${slidesJson}

REQUESTED CHANGE:
${instruction}${ragSection}

Apply this change and return the complete updated slide array.`

    } else if (type === 'suggest-outcomes') {
      const { category, courseName, courseCode, assignments, existingItems } = body

      if (!category || !['outcome', 'competency', 'skill'].includes(category)) {
        return new Response(JSON.stringify({ error: 'category must be outcome, competency, or skill' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      const categoryGuide: Record<string, string> = {
        outcome: `Learning Outcomes — what students will be able to DO by the end of the course.
Use Bloom's taxonomy action verbs (analyze, evaluate, create, apply, etc.).
Each outcome should be measurable and course-level (not lesson-level).
Example: "Evaluate the effectiveness of digital marketing campaigns using analytics data"`,
        competency: `Professional Competencies — broader professional abilities the course develops.
These are industry-aligned, transferable, and demonstrable over time.
Example: "Critical Thinking", "Data Literacy", "Cross-cultural Communication"`,
        skill: `Skills — specific, concrete, demonstrable capabilities students will gain.
These are observable and often technical or applied.
Example: "Build a pivot table in Excel", "Write a research abstract following APA format"`,
      }

      const existingList = (existingItems || []).map((item: { code: string; label: string }) => `${item.code}: ${item.label}`).join('\n') || '(none yet)'
      const assignmentList = (assignments || []).map((a: { title: string; assignment_type: string; description?: string }) =>
        `- ${a.title} (${a.assignment_type})${a.description ? ': ' + a.description.slice(0, 200) : ''}`
      ).join('\n') || '(no assignments yet)'

      systemPrompt = `You are KlasUp's Outcomes & Skills Advisor — an expert in curriculum alignment for higher education.

Given a course's assignments and existing items, suggest 3-5 new ${category === 'outcome' ? 'learning outcomes' : category === 'competency' ? 'competencies' : 'skills'} that are clearly supported by the assignments but not yet listed.

CATEGORY DEFINITION:
${categoryGuide[category]}

RULES:
- Ground every suggestion in the actual assignments provided — do not invent generic items
- Do not duplicate items already listed under "EXISTING"
- Each suggestion must have a concise "label" (2-8 words) and a "full_text" (one complete sentence)
- Return ONLY valid JSON — no markdown fences, no commentary

Return a JSON array:
[
  { "label": "short label", "full_text": "complete statement" }
]`
      maxTokens = 1500

      userMessage = `Course: ${courseName || '(unnamed)'}${courseCode ? ` (${courseCode})` : ''}

EXISTING ${category === 'outcome' ? 'LEARNING OUTCOMES' : category === 'competency' ? 'COMPETENCIES' : 'SKILLS'}:
${existingList}

COURSE ASSIGNMENTS:
${assignmentList}

Suggest 3-5 new ${category === 'outcome' ? 'learning outcomes' : category === 'competency' ? 'competencies' : 'skills'} grounded in these assignments.`

    } else if (type === 'sage-chat') {
      const { messages, currentPage, courseName } = body

      if (!messages || !Array.isArray(messages) || messages.length === 0) {
        return new Response(JSON.stringify({ error: 'Messages array is required and must not be empty' }), {
          status: 400,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      systemPrompt = SAGE_CHAT_PROMPT
      maxTokens = 400

      // For sage-chat we pass the full conversation history
      const contextLine = currentPage
        ? `\n[Context: The faculty member is currently on the "${currentPage}" page${courseName ? ` for course ${courseName}` : ''} in KlasUp.]`
        : ''

      const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: maxTokens,
          temperature: 0.7,
          system: systemPrompt + contextLine,
          messages,
        }),
      })

      if (!anthropicRes.ok) {
        const errText = await anthropicRes.text()
        return new Response(JSON.stringify({ error: `Anthropic API error (${anthropicRes.status}): ${errText}` }), {
          status: anthropicRes.status,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }

      const data = await anthropicRes.json()
      if (data.stop_reason === 'max_tokens') {
        return new Response(JSON.stringify({ error: 'Klas\u2019s response was cut short. Try a shorter message or start a new conversation.' }), {
          status: 422,
          headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        })
      }
      const reply = data.content[0].text
      return new Response(JSON.stringify({ reply }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })

    } else {
      // Micro-learning request (default) — with RAG context
      const { content, category, course, week } = body
      systemPrompt = MICRO_LEARNING_PROMPT
      maxTokens = 2000

      // Fetch relevant research articles from the knowledge base
      ragArticles = await retrieveArticles(content, category || '')
      const ragContext = formatRagContext(ragArticles)

      const ragSection = ragContext
        ? `\n\nRESEARCH CONTEXT (from KlasUp knowledge base — cite ONLY from these sources):\n---\n${ragContext}\n---`
        : '\n\nRESEARCH CONTEXT: No sources available for this content. Set research_article_id to null for all recommendations.'

      userMessage = `Faculty member teaching ${course}, ${week}.
Content category: ${category}

ASSIGNMENT TEXT — read this carefully and ground every recommendation in specific details from it:
---
${content}
---${ragSection}

Analyze the assignment text above. For each of your 4 recommendations, identify a specific element (activity, instruction, rubric criterion, prompt wording, or notable gap) in THIS submission and explain what pedagogical opportunity or gap it reveals. Do not give generic teaching advice — every recommendation must reference something concrete from the text above.`
    }

    const anthropicRes = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: 'claude-sonnet-4-6',
        max_tokens: maxTokens,
        system: systemPrompt,
        messages: [{ role: 'user', content: userMessage }],
      }),
    })

    if (!anthropicRes.ok) {
      const errText = await anthropicRes.text()
      return new Response(JSON.stringify({ error: `Anthropic API error (${anthropicRes.status}): ${errText}` }), {
        status: anthropicRes.status,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    const data = await anthropicRes.json()
    const text = data.content[0].text

    // Detect truncated responses before attempting JSON parse
    if (data.stop_reason === 'max_tokens') {
      const truncMsg = type === 'ppt-plan' || type === 'ppt-plan-custom'
        ? 'The slide outline was cut off. Try a shorter description or fewer slides.'
        : type === 'assignment-doc' || type === 'assignment-doc-update'
        ? 'The assignment document was cut off. Try simplifying the requirements or splitting into smaller sections.'
        : 'The AI response was cut off. Try a shorter input or start a new conversation.'
      return new Response(JSON.stringify({ error: truncMsg }), {
        status: 422,
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }

    // Route response by type
    if (type === 'reflection') {
      return new Response(JSON.stringify({ reflection: text }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    } else if (type === 'assignment-doc' || type === 'assignment-doc-update') {
      return new Response(JSON.stringify({ document: text }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    } else if (type === 'ppt-plan' || type === 'ppt-plan-update') {
      const slides = parseClaudeJSON(text) as Array<Record<string, unknown>>
      // Validate why_source_id against fetched articles (same pattern as micro-learning)
      const validIds = new Set(ragArticles.map((a: RagArticle) => a.id))
      for (const slide of slides) {
        if (slide.why_source_id != null && !validIds.has(slide.why_source_id as string)) {
          slide.why_source_id = null
        }
      }
      return new Response(JSON.stringify({ slides }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    } else if (type === 'suggest-outcomes') {
      const suggestions = parseClaudeJSON(text)
      return new Response(JSON.stringify({ suggestions }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    } else {
      // Micro-learning — validate research_article_ids against fetched articles
      const recommendations = parseClaudeJSON(text) as Array<Record<string, unknown>>
      const validIds = new Set(ragArticles.map((a: RagArticle) => a.id))
      for (const rec of recommendations) {
        if (rec.research_article_id != null && !validIds.has(rec.research_article_id as string)) {
          rec.research_article_id = null
        }
      }
      return new Response(JSON.stringify({ recommendations }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      })
    }
  } catch (err) {
    return new Response(JSON.stringify({ error: err.message || 'Internal server error' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    })
  }
})
