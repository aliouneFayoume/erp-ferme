// Envoi d'email transactionnel via Resend — vérification d'adresse email (migration-20). Même
// philosophie que whatsapp.js/paydunya.js : une intégration non configurée échoue proprement
// (erreur claire) plutôt que d'échouer silencieusement ou de simuler un envoi.
const RESEND_API = 'https://api.resend.com/emails';
// Même raisonnement que whatsapp.js/paydunya.js : pas de timeout par défaut sur fetch, un Resend
// muet bloquerait indéfiniment la requête d'inscription/création d'utilisateur.
const DELAI_MAX_MS = 10000;

function lireConfig() {
    return {
        apiKey: process.env.RESEND_API_KEY,
        // ex: "Massla <no-reply@massla.sn>" — nécessite un domaine vérifié côté Resend.
        from: process.env.RESEND_FROM_EMAIL,
        baseUrl: process.env.APP_BASE_URL || 'http://localhost:4000',
    };
}

function estConfigure() {
    const { apiKey, from } = lireConfig();
    return !!(apiKey && from);
}

// Audit sécurité 2026-08-27 : nomComplet est fourni par l'utilisateur (inscription self-service,
// ou choisi par un admin à la création d'un tiers) et était interpolé tel quel dans le HTML de
// l'email — un nom contenant du balisage/liens s'affichait sans échappement dans la boîte du
// destinataire, envoyé depuis l'adresse de confiance no-reply@massla.sn (vecteur de phishing
// interne). Échappement minimal (les seuls caractères significatifs en HTML), même liste que
// `esc()` côté frontend (web/js/app.js).
function echapperHtml(valeur) {
    return String(valeur ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function envoyerEmailVerification(email, nomComplet, token) {
    const { apiKey, from, baseUrl } = lireConfig();
    if (!apiKey || !from) {
        throw new Error("Intégration email non configurée (RESEND_API_KEY / RESEND_FROM_EMAIL manquants).");
    }
    const lien = `${baseUrl}/verifier-email.html?token=${encodeURIComponent(token)}`;
    const res = await fetch(RESEND_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(DELAI_MAX_MS),
        body: JSON.stringify({
            from,
            to: [email],
            subject: 'Vérifiez votre adresse e-mail — Massla',
            html: `<p>Bonjour ${echapperHtml(nomComplet)},</p><p>Cliquez sur ce lien pour activer votre compte : <a href="${lien}">${lien}</a></p><p>Ce lien expire dans 24h.</p>`,
        }),
    });

    let data = null;
    try {
        data = await res.json();
    } catch (e) {
        data = null;
    }
    if (!res.ok) {
        const message = data?.message || `Erreur HTTP ${res.status}`;
        throw new Error(`Échec de l'envoi de l'email de vérification : ${message}`);
    }
    return data;
}

// Relance de facture SaaS par email — alternative à envoyerMessageWhatsapp (routes/plateforme.js)
// tant que le numéro WhatsApp Business de la plateforme reste bloqué (voir mémoire
// erp_ferme_whatsapp_status). Envoyée à tous les admins actifs de la ferme cliente : leur email
// est déjà connu (utilisateurs.email), contrairement au numéro WhatsApp qui doit être saisi à part
// dans organisation_abonnement_saas.telephone_contact.
async function envoyerEmailRappelSaas(emails, { organisationNom, montant, dateEcheance, type, lienPaiement }) {
    const { apiKey, from } = lireConfig();
    if (!apiKey || !from) {
        throw new Error("Intégration email non configurée (RESEND_API_KEY / RESEND_FROM_EMAIL manquants).");
    }
    if (!emails || emails.length === 0) {
        throw new Error('Aucun email administrateur trouvé pour cette organisation.');
    }
    const montantFormate = `${Number(montant).toLocaleString('fr-FR')} FCFA`;
    const echeanceFormatee = new Date(dateEcheance).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
    const libelleType = type === 'CONFIGURATION' ? 'de configuration' : "d'abonnement";
    // Lien de paiement en ligne (PayDunya) : seulement une URL https, échappée comme tout texte injecté dans le HTML.
    const blocReglement =
        typeof lienPaiement === 'string' && lienPaiement.startsWith('https://')
            ? `<p><a href="${echapperHtml(lienPaiement)}" style="display:inline-block;padding:10px 18px;background:#1F5D3A;color:#ffffff;text-decoration:none;border-radius:4px;font-weight:600">Payer en ligne</a></p><p>Paiement par mobile money (Orange Money, Mixx by Yas…), en quelques secondes. Votre paiement est enregistré automatiquement.</p>`
            : '<p>Merci de contacter votre interlocuteur habituel pour effectuer le règlement.</p>';
    const res = await fetch(RESEND_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(DELAI_MAX_MS),
        body: JSON.stringify({
            from,
            to: emails,
            subject: `Facture ${libelleType} en attente — ${echapperHtml(organisationNom)}`,
            html: `<p>Bonjour,</p><p>Votre facture ${libelleType} de <strong>${montantFormate}</strong> pour ${echapperHtml(organisationNom)} est à régler (échéance : ${echeanceFormatee}).</p>${blocReglement}`,
        }),
    });

    let data = null;
    try {
        data = await res.json();
    } catch (e) {
        data = null;
    }
    if (!res.ok) {
        const message = data?.message || `Erreur HTTP ${res.status}`;
        throw new Error(`Échec de l'envoi de l'email de rappel : ${message}`);
    }
    return data;
}

// Envoi simple via Resend pour les messages transactionnels courts (mêmes garde-fous que les autres fonctions de ce fichier).
async function envoyerViaResend({ to, subject, html }) {
    const { apiKey, from } = lireConfig();
    if (!apiKey || !from) {
        throw new Error("Intégration email non configurée (RESEND_API_KEY / RESEND_FROM_EMAIL manquants).");
    }
    const res = await fetch(RESEND_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(DELAI_MAX_MS),
        body: JSON.stringify({ from, to: [to], subject, html }),
    });
    let data = null;
    try {
        data = await res.json();
    } catch (e) {
        data = null;
    }
    if (!res.ok) {
        throw new Error(`Échec de l'envoi de l'e-mail : ${data?.message || `Erreur HTTP ${res.status}`}`);
    }
    return data;
}

// « Mot de passe oublié ? » (routes/auth.js) : lien à usage unique, valable 1 heure. Le jeton en clair n'existe que
// dans ce lien ; seul son hash est stocké.
async function envoyerEmailReinitialisation(email, nomComplet, token) {
    const { baseUrl } = lireConfig();
    const lien = `${baseUrl}/reinitialiser-mot-de-passe.html?token=${encodeURIComponent(token)}`;
    return envoyerViaResend({
        to: email,
        subject: 'Réinitialisez votre mot de passe — Massla',
        html: `<p>Bonjour ${echapperHtml(nomComplet)},</p>
               <p>Vous avez demandé à réinitialiser votre mot de passe Massla. Cliquez sur ce lien pour en choisir un nouveau :</p>
               <p><a href="${lien}">${lien}</a></p>
               <p>Ce lien est valable 1 heure et ne peut servir qu'une seule fois.</p>
               <p>Vous n'êtes pas à l'origine de cette demande ? Ignorez simplement ce message : votre mot de passe reste inchangé.</p>`,
    });
}

// Confirmation après un changement réussi : prévient le propriétaire du compte si ce n'était pas lui.
async function envoyerEmailMotDePasseModifie(email, nomComplet) {
    return envoyerViaResend({
        to: email,
        subject: 'Votre mot de passe Massla a été modifié',
        html: `<p>Bonjour ${echapperHtml(nomComplet)},</p>
               <p>Le mot de passe de votre compte Massla vient d'être modifié. Vous avez été déconnecté des autres appareils.</p>
               <p>Ce n'était pas vous ? Écrivez-nous tout de suite à <a href="mailto:admin@massla.sn">admin@massla.sn</a>.</p>`,
    });
}

const PREFERENCES_CONTACT = { whatsapp: 'WhatsApp', telephone: 'Appel téléphonique', email: 'Email' };
const SECTEURS_CONTACT = { avicole: 'Aviculture', piscicole: 'Pisciculture', maraicher: 'Maraîchage', elevage: 'Élevage' };

// Formulaire public massla.sn/decouvrir (routes/contact.js) : simple notification à l'équipe, pas
// de compte ni de tenant à ce stade (visiteur pas encore client). reply_to pointe vers l'adresse du
// visiteur pour que répondre depuis la boîte de réception aille directement à lui, sans copier-coller.
async function envoyerNotificationContact({ nom, email: emailVisiteur, whatsapp, preference = '', secteurs = [], nomFerme = '', ville = '', source = 'demo' }) {
    const { apiKey, from } = lireConfig();
    if (!apiKey || !from) {
        throw new Error("Intégration email non configurée (RESEND_API_KEY / RESEND_FROM_EMAIL manquants).");
    }
    const destinataire = process.env.CONTACT_NOTIFICATION_EMAIL || 'admin@massla.sn';
    const res = await fetch(RESEND_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(DELAI_MAX_MS),
        body: JSON.stringify({
            from,
            to: [destinataire],
            reply_to: emailVisiteur,
            subject: `${source === 'essai' ? "Nouvelle demande d'essai gratuit" : 'Nouvelle demande de démonstration'} — ${echapperHtml(nom)}`,
            html: `<p>Nouvelle demande depuis massla.sn/decouvrir :</p>
                   <ul>
                     <li><strong>Type de demande :</strong> ${source === 'essai' ? 'Essai gratuit' : 'Démonstration'}</li>
                     <li><strong>Nom :</strong> ${echapperHtml(nom)}</li>
                     <li><strong>Email :</strong> ${echapperHtml(emailVisiteur)}</li>
                     <li><strong>WhatsApp :</strong> ${echapperHtml(whatsapp)} — <a href="https://wa.me/${encodeURIComponent(String(whatsapp).replace(/\D/g, ''))}">ouvrir la discussion WhatsApp</a></li>
                     ${secteurs.length ? `<li><strong>Secteur(s) :</strong> ${secteurs.map((s) => echapperHtml(SECTEURS_CONTACT[s] || s)).join(', ')}</li>` : ''}
                     ${nomFerme ? `<li><strong>Ferme :</strong> ${echapperHtml(nomFerme)}</li>` : ''}
                     ${ville ? `<li><strong>Ville :</strong> ${echapperHtml(ville)}</li>` : ''}
                     ${preference ? `<li><strong>Préfère être recontacté par :</strong> ${echapperHtml(PREFERENCES_CONTACT[preference] || preference)}</li>` : ''}
                   </ul>`,
        }),
    });

    let data = null;
    try {
        data = await res.json();
    } catch (e) {
        data = null;
    }
    if (!res.ok) {
        const message = data?.message || `Erreur HTTP ${res.status}`;
        throw new Error(`Échec de l'envoi de la notification de contact : ${message}`);
    }
    return data;
}

// Une ferme vient d'ouvrir son essai gratuit (numéro WhatsApp confirmé, voir notificationsEssai.js). Contrairement au push ntfy
// (service public, donc sans numéro), cet e-mail porte le numéro et un lien WhatsApp pour écrire à la personne. Toutes les valeurs
// viennent d'un formulaire public : échappées avant d'entrer dans le HTML, et sans saut de ligne dans l'objet.
async function envoyerNotificationEssai({ nomFerme, telephone, secteurs = [], source = 'essai', codePartenaire = '' }) {
    const destinataire = process.env.CONTACT_NOTIFICATION_EMAIL || 'admin@massla.sn';
    const objet = String(nomFerme || 'Ferme sans nom').replace(/[\r\n]+/g, ' ');
    return envoyerViaResend({
        to: destinataire,
        subject: `Nouvel essai gratuit ouvert — ${objet}`,
        html: `<p>Une ferme vient d'ouvrir son essai gratuit (numéro WhatsApp confirmé) :</p>
               <ul>
                 <li><strong>Ferme :</strong> ${echapperHtml(nomFerme)}</li>
                 <li><strong>WhatsApp :</strong> ${echapperHtml(telephone)} — <a href="https://wa.me/${encodeURIComponent(String(telephone || '').replace(/\D/g, ''))}">ouvrir la discussion WhatsApp</a></li>
                 ${secteurs.length ? `<li><strong>Secteur(s) :</strong> ${secteurs.map((s) => echapperHtml(s)).join(', ')}</li>` : ''}
                 <li><strong>Origine :</strong> ${source === 'demo' ? 'demande de démonstration' : 'essai gratuit'}</li>
                 ${codePartenaire ? `<li><strong>Code partenaire :</strong> ${echapperHtml(codePartenaire)}</li>` : ''}
               </ul>
               <p>Pensez à lui écrire dans les 24 h : c'est là que l'intérêt est le plus fort.</p>`,
    });
}

// Pic d'inscriptions : un seul e-mail récapitulatif à la place de N e-mails individuels (voir notificationsEssai.js).
async function envoyerRecapEssais(nombre) {
    const destinataire = process.env.CONTACT_NOTIFICATION_EMAIL || 'admin@massla.sn';
    const n = Number(nombre) || 0;
    return envoyerViaResend({
        to: destinataire,
        subject: `${n} essai${n > 1 ? 's' : ''} gratuit${n > 1 ? 's' : ''} ouvert${n > 1 ? 's' : ''} (récapitulatif)`,
        html: `<p>${n} nouvelle${n > 1 ? 's' : ''} ferme${n > 1 ? 's' : ''} d'essai ${n > 1 ? 'ont' : 'a'} été ouverte${n > 1 ? 's' : ''} pendant un pic d'inscriptions, regroupée${n > 1 ? 's' : ''} pour ne pas surcharger votre boîte.</p>
               <p>Le détail (nom, numéro WhatsApp, origine) est dans Support plateforme, ou dans Supabase avec la requête sur les fermes récentes.</p>`,
    });
}

// Nouvel avis en attente (routes/avis.js) : notifie l'équipe avec un lien d'approbation en un
// clic, même pattern que envoyerEmailVerification (jeton en clair dans le lien, seul son hash est
// stocké côté serveur) — évite d'avoir à se connecter à la vue Support plateforme pour un simple
// avis positif. La modération depuis cette vue reste possible dans tous les cas (dépublier/supprimer,
// ou approuver si le lien a expiré).
async function envoyerNotificationAvis({ nom, nomFerme, note, commentaire, token }) {
    const { apiKey, from, baseUrl } = lireConfig();
    if (!apiKey || !from) {
        throw new Error("Intégration email non configurée (RESEND_API_KEY / RESEND_FROM_EMAIL manquants).");
    }
    const destinataire = process.env.CONTACT_NOTIFICATION_EMAIL || 'admin@massla.sn';
    const lienApprobation = `${baseUrl}/approuver-avis.html?token=${encodeURIComponent(token)}`;
    const etoiles = '★'.repeat(note) + '☆'.repeat(5 - note);
    const res = await fetch(RESEND_API, {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(DELAI_MAX_MS),
        body: JSON.stringify({
            from,
            to: [destinataire],
            subject: `Nouvel avis en attente — ${echapperHtml(nom)} (${etoiles})`,
            html: `<p>Nouvel avis soumis depuis massla.sn/decouvrir, en attente de validation :</p>
                   <ul>
                     <li><strong>Nom :</strong> ${echapperHtml(nom)}</li>
                     ${nomFerme ? `<li><strong>Ferme :</strong> ${echapperHtml(nomFerme)}</li>` : ''}
                     <li><strong>Note :</strong> ${etoiles}</li>
                     <li><strong>Commentaire :</strong> ${echapperHtml(commentaire)}</li>
                   </ul>
                   <p><a href="${lienApprobation}">Approuver et publier cet avis</a></p>
                   <p>Ce lien est valable 30 jours. Pour dépublier ou supprimer un avis, utilisez la vue Support plateforme.</p>`,
        }),
    });

    let data = null;
    try {
        data = await res.json();
    } catch (e) {
        data = null;
    }
    if (!res.ok) {
        const message = data?.message || `Erreur HTTP ${res.status}`;
        throw new Error(`Échec de l'envoi de la notification d'avis : ${message}`);
    }
    return data;
}

module.exports = { envoyerEmailVerification, envoyerEmailReinitialisation, envoyerEmailMotDePasseModifie, envoyerEmailRappelSaas, envoyerNotificationContact, envoyerNotificationAvis, envoyerNotificationEssai, envoyerRecapEssais, estConfigure };
