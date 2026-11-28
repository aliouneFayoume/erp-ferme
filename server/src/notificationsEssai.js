// Notifications à l'équipe quand une ferme OUVRE son essai gratuit, c'est-à-dire à la première confirmation de son numéro WhatsApp
// (routes/essai.js, POST /verifier) — pas à la création du compte, qui précède la saisie du code : y notifier aurait prévenu aussi
// pour les fautes de frappe et les robots, qui ne confirment jamais leur numéro.
//
// Deux canaux, jamais bloquants (une panne d'un canal ne doit ni retarder ni casser l'ouverture de l'essai) :
//   - push ntfy (le même service que les alertes de monitoring, sujet NTFY_TOPIC déjà présent dans server/.env) : instantané sur le
//     téléphone, SANS le numéro de la personne — ntfy.sh est un service public, le numéro est une donnée personnelle du client ;
//   - e-mail détaillé (avec le numéro et un lien WhatsApp), même mécanisme que la notification du formulaire de contact.
//
// Pic (vidéo d'un partenaire) : au-delà de MAX_IMMEDIAT notifications dans une fenêtre de FENETRE_MS, les suivantes sont comptées et
// remplacées par UN récapitulatif à la fin de la fenêtre — sinon quelques dizaines d'inscriptions noieraient le téléphone et
// épuiseraient le quota d'e-mails. Le détail de chaque ferme reste dans la base (Support plateforme). L'état est en mémoire : un
// redémarrage du serveur pendant un pic perd au pire un récapitulatif, jamais une inscription.
const email = require('./email');

const FENETRE_MS = 10 * 60 * 1000;
const MAX_IMMEDIAT = 5;
// Même raisonnement que email.js / whatsapp.js : pas de timeout par défaut sur fetch.
const DELAI_PUSH_MS = 5000;
const NTFY_URL = 'https://ntfy.sh';

/**
 * Compteur de notifications par fenêtre glissante simple. `enregistrer()` répond 'immediat' (l'appelant notifie tout de suite)
 * ou 'regroupe' (compté ; un récapitulatif part à la fin de la fenêtre via `envoyerRecap(nombre)`).
 * `maintenant` et `planifier` sont injectables pour les tests.
 */
function creerRegroupeur({ maxImmediat = MAX_IMMEDIAT, fenetreMs = FENETRE_MS, envoyerRecap, maintenant = Date.now, planifier = setTimeout } = {}) {
    let debutFenetre = 0;
    let nbDansFenetre = 0;
    let enAttente = 0;
    let minuteur = null;

    function enregistrer() {
        const t = maintenant();
        if (t - debutFenetre >= fenetreMs) {
            debutFenetre = t;
            nbDansFenetre = 0;
        }
        if (nbDansFenetre < maxImmediat) {
            nbDansFenetre += 1;
            return 'immediat';
        }
        enAttente += 1;
        if (!minuteur) {
            minuteur = planifier(() => {
                const nombre = enAttente;
                enAttente = 0;
                minuteur = null;
                if (nombre > 0 && envoyerRecap) envoyerRecap(nombre);
            }, Math.max(0, debutFenetre + fenetreMs - t));
            // Ne retient pas l'arrêt propre du process (tests, redémarrage).
            if (minuteur && typeof minuteur.unref === 'function') minuteur.unref();
        }
        return 'regroupe';
    }

    return { enregistrer };
}

/** Push ntfy en JSON (les en-têtes HTTP de fetch n'acceptent pas les accents/tirets cadratins ; le corps JSON, si). */
async function envoyerPush({ titre, message, tags = [] }, { fetchFn = fetch, topic = process.env.NTFY_TOPIC } = {}) {
    if (!topic) return false; // sujet non configuré (dev, tests) : pas d'appel réseau
    const res = await fetchFn(NTFY_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(DELAI_PUSH_MS),
        body: JSON.stringify({ topic, title: titre, message, tags }),
    });
    if (!res.ok) throw new Error(`ntfy : erreur HTTP ${res.status}`);
    return true;
}

/** Ligne du push : jamais de numéro de téléphone. */
function lignePush({ nomFerme, secteurs = [], source, codePartenaire }) {
    const parties = [String(nomFerme || 'Ferme sans nom')];
    if (secteurs.length) parties.push(secteurs.join(', '));
    if (codePartenaire) parties.push(`code ${codePartenaire}`);
    if (source === 'demo') parties.push('via demande de démo');
    return parties.join(' — ');
}

async function envoyerRecap(nombre) {
    const message = `${nombre} nouvelle${nombre > 1 ? 's' : ''} ferme${nombre > 1 ? 's' : ''} d'essai en plus depuis le dernier envoi (regroupées pour ne pas surcharger). Détail : Support plateforme.`;
    const resultats = await Promise.allSettled([
        envoyerPush({ titre: 'Essais ouverts (récapitulatif)', message, tags: ['seedling'] }),
        email.estConfigure() ? email.envoyerRecapEssais(nombre) : Promise.resolve(),
    ]);
    for (const r of resultats) if (r.status === 'rejected') console.error('Notification de récapitulatif des essais en échec :', r.reason);
}

const regroupeurParDefaut = creerRegroupeur({ envoyerRecap });

/**
 * Prévient l'équipe qu'une ferme vient d'ouvrir son essai. Ne rejette JAMAIS (l'appelant ne l'attend pas) ; renvoie ce qui a été
 * fait ('envoye' | 'regroupe' | 'erreur') pour les tests. Les dépendances sont injectables.
 */
async function notifierNouvelEssai(infos, deps = {}) {
    const d = {
        push: envoyerPush,
        envoyerEmail: email.envoyerNotificationEssai,
        emailConfigure: email.estConfigure,
        regroupeur: regroupeurParDefaut,
        ...deps,
    };
    try {
        if (d.regroupeur.enregistrer() === 'regroupe') return 'regroupe';
        const resultats = await Promise.allSettled([
            d.push({ titre: 'Nouvel essai ouvert', message: lignePush(infos), tags: ['seedling'] }),
            d.emailConfigure() ? d.envoyerEmail(infos) : Promise.resolve(),
        ]);
        for (const r of resultats) if (r.status === 'rejected') console.error("Notification d'essai en échec :", r.reason);
        return 'envoye';
    } catch (err) {
        console.error("Notification d'essai en échec :", err);
        return 'erreur';
    }
}

module.exports = { notifierNouvelEssai, creerRegroupeur, envoyerPush, lignePush, FENETRE_MS, MAX_IMMEDIAT };
