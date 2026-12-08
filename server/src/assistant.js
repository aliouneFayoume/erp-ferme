// Assistant IA conversationnel (conseil agricole) via l'API Claude — même philosophie que
// email.js/whatsapp.js : une intégration non configurée échoue clairement (503 côté route) plutôt
// que de simuler une réponse.
const Anthropic = require('@anthropic-ai/sdk');

const MODELE = 'claude-sonnet-5';
const MAX_TOKENS_REPONSE = 1024;

// Périmètre validé avec l'utilisateur (voir mémoire erp_ferme_ai_assistant_project) : cultures
// cultivables au Sénégal, races de poulets/tilapia/poisson-chat/bovins-ovins-caprins élevées au
// Sénégal — maladies, traitements, alimentation/engrais/compostage — plus une clause ouverte pour
// tout sujet adjacent utile à un exploitant, sans sur-restreindre.
const SYSTEM_PROMPT = `Tu es l'assistant agricole intégré à Massla, l'application de gestion de ferme utilisée par des exploitants de fermes au Sénégal (maraîchage, aviculture, pisciculture, élevage).

Réponds toujours en français, même si la question contient des mots en wolof ou dans une autre langue locale. Sois clair, concret et pratique — les utilisateurs ne sont pas des spécialistes techniques.

Ton domaine de compétence :
- Les cultures cultivables au Sénégal : leurs maladies, comment les traiter, l'utilisation d'engrais adaptés, et le compostage.
- Les races de poulets élevées au Sénégal : leurs maladies, traitements, et alimentation.
- Le tilapia et le poisson-chat : leurs maladies, traitements, et alimentation.
- Les bovins, ovins et caprins élevés au Sénégal : leurs maladies, traitements, et alimentation.
- Tout sujet adjacent à ces thèmes qui pourrait être utile à un exploitant agricole sénégalais (par exemple : calendrier de plantation, gestion de l'eau, stockage post-récolte).

Si une question sort clairement de ce périmètre (par exemple : questions sans rapport avec l'agriculture/l'élevage, support technique sur l'application elle-même, ou tout autre sujet), réponds poliment que tu es spécialisé dans le conseil agricole et invite l'utilisateur à utiliser l'onglet "Support client" de l'application pour le reste. Ne tente jamais de répondre à une question hors de ton périmètre.`;

// Fournisseur local optionnel : LM Studio expose une API compatible OpenAI (par défaut
// http://localhost:1234/v1). Activé UNIQUEMENT si LMSTUDIO_BASE_URL est défini ; sinon l'assistant
// reste sur l'API Claude, comportement inchangé. Attention : LM Studio tourne sur le PC de
// l'utilisateur — un serveur déployé (VPS/Docker) ne peut pas l'atteindre sans tunnel ou réseau privé.
function urlLmStudio() {
    const url = (process.env.LMSTUDIO_BASE_URL || '').trim().replace(/\/+$/, '');
    return url || null;
}

function estConfigure() {
    return !!urlLmStudio() || !!process.env.ANTHROPIC_API_KEY;
}

// Les modèles à raisonnement dépensent beaucoup de tokens avant de répondre : budget plus large
// que pour Claude, sinon la réponse visible peut être coupée ou vide.
const MAX_TOKENS_LOCAL_DEFAUT = 4096;
// Un modèle 27-30B sur portable est lent : délai par défaut de 5 minutes.
const DELAI_LOCAL_DEFAUT_MS = 300000;

function entierPositif(valeur, defaut) {
    const n = Number(valeur);
    return Number.isInteger(n) && n > 0 ? n : defaut;
}

// Retire un éventuel bloc de réflexion <think>...</think> que certains modèles laissent dans le contenu.
function nettoyerReponseLocale(texte) {
    return String(texte || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
}

async function demanderConseilLmStudio(historique, baseUrl) {
    const corps = {
        model: process.env.LMSTUDIO_MODEL || 'local-model',
        messages: [{ role: 'system', content: SYSTEM_PROMPT }, ...historique],
        max_tokens: entierPositif(process.env.LMSTUDIO_MAX_TOKENS, MAX_TOKENS_LOCAL_DEFAUT),
        stream: false,
    };
    // Facultatif (ex. low | medium | high) : transmis tel quel, seulement s'il est défini.
    if (process.env.LMSTUDIO_REASONING_EFFORT) corps.reasoning_effort = process.env.LMSTUDIO_REASONING_EFFORT;
    // Facultatif : LM Studio n'exige pas de clé, mais un proxy devant lui peut en demander une.
    const entetes = { 'Content-Type': 'application/json' };
    if (process.env.LMSTUDIO_API_KEY) entetes.Authorization = `Bearer ${process.env.LMSTUDIO_API_KEY}`;

    const reponseHttp = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: entetes,
        body: JSON.stringify(corps),
        signal: AbortSignal.timeout(entierPositif(process.env.LMSTUDIO_TIMEOUT_MS, DELAI_LOCAL_DEFAUT_MS)),
    });
    if (!reponseHttp.ok) {
        throw new Error(`LM Studio a répondu HTTP ${reponseHttp.status}.`);
    }
    const donnees = await reponseHttp.json();
    const texte = nettoyerReponseLocale(donnees && donnees.choices && donnees.choices[0] && donnees.choices[0].message && donnees.choices[0].message.content);
    if (!texte) throw new Error('LM Studio a renvoyé une réponse vide (budget de tokens épuisé par le raisonnement ?).');
    return texte;
}

// `historique` : [{ role: 'user'|'assistant', content: string }, ...] — l'API Claude est sans
// état, l'appelant renvoie l'historique complet à chaque appel (voir routes/assistant.js pour la
// validation des messages avant cet appel).
async function demanderConseil(historique) {
    if (!estConfigure()) {
        throw new Error('Intégration IA non configurée (LMSTUDIO_BASE_URL ou ANTHROPIC_API_KEY manquant).');
    }
    const baseUrlLocale = urlLmStudio();
    if (baseUrlLocale) return demanderConseilLmStudio(historique, baseUrlLocale);
    const client = new Anthropic();
    const response = await client.messages.create({
        model: MODELE,
        max_tokens: MAX_TOKENS_REPONSE,
        system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
        messages: historique,
    });
    const blocTexte = response.content.find((bloc) => bloc.type === 'text');
    return blocTexte ? blocTexte.text : '';
}

module.exports = { demanderConseil, estConfigure };
