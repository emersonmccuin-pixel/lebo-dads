// AI helpers for Happening: read event pages that have no feed, and tag every event (topic, kid-friendly, ages, one-line summary).
// Runs when OPENAI_API_KEY (preferred if both are set) or ANTHROPIC_API_KEY is set; everything else in the app works without it.
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';

const MODEL = 'claude-opus-5-5';
export const aiEnabled = () => !!(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY);
let client = null;
const cl = () => (client ||= new Anthropic());

// OpenAI: OPENAI_MODEL if set, otherwise the newest "mini" model this key can use (fast and cheap), else the newest gpt model
let oai = null, oaiModel = null;
async function openaiModel() {
  if (oaiModel) return oaiModel;
  if (process.env.OPENAI_MODEL) return (oaiModel = process.env.OPENAI_MODEL);
  const ids = []; for await (const m of oai.models.list()) ids.push(m);
  const pick = re => ids.filter(m => re.test(m.id)).sort((a, b) => b.created - a.created)[0]?.id;
  oaiModel = pick(/^gpt-\d+(\.\d+)?-mini$/) || pick(/^gpt-\d+(\.\d+)?$/) || 'gpt-4o-mini';
  console.log('AI: using OpenAI model', oaiModel);
  return oaiModel;
}
async function askOpenAI({ system, user, schema }) {
  oai ||= new OpenAI();
  const r = await oai.chat.completions.create({
    model: await openaiModel(),
    messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
    response_format: { type: 'json_schema', json_schema: { name: 'result', strict: true, schema } },
  });
  const ch = r.choices[0];
  if (ch.message.refusal) throw new Error('the model declined: ' + ch.message.refusal);
  if (ch.finish_reason === 'length') throw new Error('the answer was cut off');
  return JSON.parse(ch.message.content);
}

// one structured-output request; with Claude, refusals fall back to another model server-side
async function ask({ system, user, schema, effort = 'low', maxTokens = 16000 }) {
  if (process.env.OPENAI_API_KEY) return askOpenAI({ system, user, schema });
  const r = await cl().beta.messages.create({
    model: MODEL, max_tokens: maxTokens,
    betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default',
    output_config: { effort, format: { type: 'json_schema', schema } },
    system, messages: [{ role: 'user', content: user }],
  });
  if (r.stop_reason === 'refusal') throw new Error('the model declined this request');
  if (r.stop_reason === 'max_tokens') throw new Error('the answer was cut off');
  const t = r.content.find(b => b.type === 'text');
  if (!t) throw new Error('no answer');
  return JSON.parse(t.text);
}

export const THEMES = ['kids', 'teens', 'outdoors', 'arts', 'learning', 'games', 'active', 'food', 'community'];

// ---- reading an event page ----
const EVENT_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['events'],
  properties: { events: { type: 'array', items: {
    type: 'object', additionalProperties: false,
    required: ['title', 'date', 'end_date', 'start_time', 'end_time', 'place', 'address', 'description', 'url'],
    properties: {
      title: { type: 'string' },
      date: { type: 'string', description: 'YYYY-MM-DD' },
      end_date: { type: 'string', description: 'YYYY-MM-DD, same as date for one-day events' },
      start_time: { type: 'string', description: '24-hour HH:MM, or empty if not given' },
      end_time: { type: 'string', description: '24-hour HH:MM, or empty if not given' },
      place: { type: 'string', description: 'venue name' },
      address: { type: 'string', description: 'street address if given, else empty' },
      description: { type: 'string', description: 'one or two plain sentences from the page: what it is, cost if stated' },
      url: { type: 'string', description: 'a link given for this event on the page, else empty' },
    } } } },
};
export async function extractEvents({ text, sourceName, pageUrl, today }) {
  const out = await ask({
    effort: 'medium',
    system: 'You extract event listings from community web pages for a neighborhood app in Mt. Lebanon, Pennsylvania (Pittsburgh South Hills). Use only what the page states; never guess dates, times or places. Times are local (America/New_York).',
    user: `Today is ${today}. Below is the text of a page from ${sourceName} (${pageUrl}).

List every event on it that happens on or after today, up to 60 days out.
- An event with several dates becomes one entry per date, unless it is one continuous run (a sale, an exhibit), which is one entry with date and end_date.
- A recurring weekly schedule (for example public skating hours) becomes one entry per session for the next 14 days, but only if the page clearly says the schedule applies to those dates; skip schedules labeled for another season.
- Skip meetings of boards and committees, ads, deadlines, and anything without a specific date.
- If nothing qualifies, return an empty list.

PAGE TEXT:
${text}`,
    schema: EVENT_SCHEMA,
  });
  return out.events || [];
}

// ---- tagging events ----
const TAG_SCHEMA = {
  type: 'object', additionalProperties: false, required: ['tags'],
  properties: { tags: { type: 'array', items: {
    type: 'object', additionalProperties: false, required: ['id', 'themes', 'kids', 'teens', 'ages', 'summary'],
    properties: {
      id: { type: 'string' },
      themes: { type: 'array', items: { type: 'string', enum: THEMES.filter(t => t !== 'kids' && t !== 'teens') } },
      kids: { type: 'boolean', description: 'good for a parent to bring young or school-age kids' },
      teens: { type: 'boolean', description: 'aimed at or good for teens' },
      ages: { type: 'string', description: 'stated or clearly implied ages, like "2-5" or "grades 5-8" or "all ages"; empty if unclear' },
      summary: { type: 'string', description: 'one short plain sentence a busy parent can skim, no hype; empty if the title says it all' },
    } } } },
};
export async function tagEvents(events) {
  const lines = events.map(e => JSON.stringify({ id: e.id, title: e.title, place: e.place, source: e.src, category: e.cat || '', description: (e.about || '').slice(0, 600) })).join('\n');
  const out = await ask({
    system: 'You label community events for a dads\' app in Mt. Lebanon, Pennsylvania so they can be filtered. Be accurate and conservative: tag a topic only when the event is clearly about it.',
    user: `Label each event below (one JSON object per line). Topics: outdoors (nature, parks, outdoor activities), arts (art, crafts, music, film, theater, books, writing), learning (classes, talks, STEM, history, languages, careers), games (board, video, tabletop, trivia), active (sports, fitness, yoga, dance, skating), food (food or drink is the point), community (festivals, holidays, markets, fundraisers, civic gatherings). Return one entry per id, same ids.

${lines}`,
    schema: TAG_SCHEMA,
    maxTokens: 32000,
  });
  return out.tags || [];
}
