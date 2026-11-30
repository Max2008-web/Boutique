// Gemini texte (REST generateContent) : classification d'instructions, résumés, agent à outils (propriétaire, SMS).
import { config } from './config.js';
import { log, sleep } from './util.js';

async function post(model, body, attempt = 0) {
  if (!config.gemini.apiKey) throw new Error('GEMINI_API_KEY manquante');
  const res = await fetch(`${config.gemini.restBase}/models/${model}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': config.gemini.apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(45000),
  });
  if ((res.status === 429 || res.status >= 500) && attempt < 2) {
    await sleep(800 * 2 ** attempt);
    return post(model, body, attempt + 1);
  }
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

export function toGeminiSchema(s) {
  return s; // schémas JSON simples (type en minuscules) acceptés par l'API
}

/** Un appel generateContent. Renvoie {text, functionCalls, content}. */
export async function generate({ system, contents, tools, json = false, temperature = 0.4, model = config.gemini.textModel, schema }) {
  const body = { contents, generationConfig: { temperature } };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (tools?.length) body.tools = [{ functionDeclarations: tools.map(({ name, description, parameters }) => ({ name, description, parameters })) }];
  if (json) { body.generationConfig.responseMimeType = 'application/json'; if (schema) body.generationConfig.responseSchema = schema; }
  const data = await post(model, body);
  const cand = data.candidates?.[0];
  const content = cand?.content || { role: 'model', parts: [] };
  const parts = content.parts || [];
  return {
    text: parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('').trim(),
    functionCalls: parts.filter((p) => p.functionCall).map((p) => p.functionCall),
    content: { role: 'model', parts },
    finishReason: cand?.finishReason,
  };
}

export async function generateText(prompt, opts = {}) {
  const r = await generate({ ...opts, contents: [{ role: 'user', parts: [{ text: prompt }] }] });
  return r.text;
}

export async function generateJson(prompt, opts = {}) {
  const r = await generate({ ...opts, json: true, contents: [{ role: 'user', parts: [{ text: prompt }] }] });
  try { return JSON.parse(r.text); } catch {
    const m = r.text.match(/\{[\s\S]*\}|\[[\s\S]*\]/);
    if (m) return JSON.parse(m[0]);
    throw new Error('Réponse JSON invalide du modèle');
  }
}

/**
 * Boucle agent : le modèle appelle des outils {name, description, parameters, handler} jusqu'à répondre en texte.
 * `contents` est l'historique (modifié en place avec les tours du modèle et des outils).
 */
export async function runToolLoop({ system, contents, tools, maxSteps = 8, temperature = 0.3, onToolCall }) {
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (let step = 0; step < maxSteps; step++) {
    const r = await generate({ system, contents, tools, temperature });
    contents.push(r.content);
    if (!r.functionCalls.length) return { text: r.text, contents };
    const responses = [];
    for (const fc of r.functionCalls) {
      let out;
      try {
        const tool = byName[fc.name];
        if (!tool) throw new Error(`Outil inconnu: ${fc.name}`);
        out = await tool.handler(fc.args || {});
        onToolCall?.(fc.name, fc.args, out);
      } catch (e) {
        log.warn('tool error', fc.name, e.message);
        out = { error: e.message };
      }
      responses.push({ functionResponse: { name: fc.name, response: { output: out } } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  return { text: 'Action terminée (limite d’étapes atteinte).', contents };
}
