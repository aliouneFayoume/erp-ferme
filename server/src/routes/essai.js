// Essai gratuit autonome (Easystart phase 3, migration-35) : inscription et connexion par numéro WhatsApp + code à 6 chiffres,
// sans e-mail ni mot de passe. Les trois routes publiques répondent TOUJOURS la même chose que le numéro existe ou non
// (jamais de « ce numéro n'a pas de compte ») : seule la saisie du bon code ouvre une session.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { signToken, requireAuth, checkRole, queryPreTenant, queryPreTenantPlateforme, queryAvecTenant, attachTenantConnection } = require('../auth');
const { logAudit } = require('../audit');
const { normaliserTelephone } = require('../validation');
const { creerFermeEssai, filiereValide } = require('../creerFermeEssai');
const { modeOstreiculture } = require('../ostreiculture');
const { normaliserCodePartenaire, trouverPartenaireActif, MESSAGE_CODE_INCONNU } = require('../partenaires');
const { notifierNouvelEssai } = require('../notificationsEssai');
const {
    MAX_TENTATIVES_CODE,
    DELAI_RENVOI_SECONDES,
    essaiAutonomeDisponible,
    plafondsCodes,
    debutJourUtc,
    genererCodeConnexion,
    codeCorrespond,
    envoyerCodeConnexion,
} = require('../essaiAutonome');

const limiteur = (fenetreMinutes, limite, message) =>
    rateLimit({
        windowMs: fenetreMinutes * 60 * 1000,
        limit: limite,
        standardHeaders: true,
        legacyHeaders: false,
        message: { erreur: message },
    });

// Une inscription crée une ferme ET déclenche un message WhatsApp facturé : plus strict qu'une simple connexion.
const limiteurInscription = limiteur(60, 5, "Trop de tentatives d'inscription. Réessayez plus tard.");
// Demander un code = un message WhatsApp envoyé à un tiers : même plafond que l'inscription.
const limiteurCode = limiteur(60, 8, 'Trop de demandes de code. Réessayez plus tard.');
// Un code à 6 chiffres a peu d'entropie : en plus des 5 essais par code (base), un plafond par adresse IP.
const limiteurVerifier = limiteur(15, 10, 'Trop de tentatives. Réessayez plus tard.');

const MESSAGE_CODE_ENVOYE = (telephone) =>
    `Si ce numéro peut recevoir WhatsApp, un code à 6 chiffres vient de lui être envoyé (${telephone}). Il est valable 10 minutes. ` +
    `Pas reçu ? Vous pouvez en redemander un au bout d'une minute.`;
const MESSAGE_CODE_INVALIDE = 'Code incorrect ou expiré. Redemandez un code.';
const MESSAGE_SATURE = "Beaucoup de demandes aujourd'hui : l'essai gratuit est momentanément saturé. Réessayez demain, ou écrivez-nous sur WhatsApp : nous ouvrons votre essai avec vous.";
// Chaque code envoyé est tracé dans le journal d'audit : c'est ce qui permet de compter les envois du jour (plafonds), sans table de plus.
// Rangé sur `utilisateurs` avec une action qui n'est ni LOGIN ni une saisie : invisible dans l'activité plateforme.
const ACTION_CODE_ENVOYE = 'CODE_ENVOYE';
const NOM_FERME_REGEX = /^[^<>\u0000-\u001F]{2,100}$/;

function exigerDisponible(req, res, next) {
    if (!essaiAutonomeDisponible()) {
        return res.status(503).json({ erreur: "L'essai gratuit n'est pas encore ouvert. Demandez votre démonstration, nous vous répondons sur WhatsApp." });
    }
    next();
}

module.exports = function essaiRoutes(pool) {
    const router = express.Router();

    /** Nombre de codes envoyés aujourd'hui (UTC) : sur toute la plateforme, ou pour un seul compte. Lecture cross-tenant, hors contexte ferme. */
    async function nombreCodesAujourdhui(utilisateurId = null) {
        const params = [debutJourUtc(), ACTION_CODE_ENVOYE];
        let sql = `SELECT COUNT(*) AS n FROM audit_logs WHERE table_name = 'utilisateurs' AND action = $2 AND cree_le >= $1`;
        if (utilisateurId !== null) {
            params.push(utilisateurId);
            sql += ` AND utilisateur_id = $3`;
        }
        const r = await queryPreTenantPlateforme(pool, sql, params);
        return Number(r.rows[0].n);
    }

    /** Plafond de budget : refuse nettement (503) toute inscription ou demande de code une fois le plafond du jour atteint. */
    async function exigerCapacite(req, res, next) {
        try {
            if ((await nombreCodesAujourdhui()) >= plafondsCodes().global) {
                console.error(`Essai autonome : plafond quotidien de codes atteint (${plafondsCodes().global}) — demandes refusées jusqu'à demain (UTC).`);
                return res.status(503).json({ erreur: MESSAGE_SATURE, code: 'ESSAI_SATURE' });
            }
            next();
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de la vérification de la capacité de l'essai." });
        }
    }

    /** Compte (essai) rattaché à ce numéro, ferme non supprimée — lecture avant tout contexte tenant (policy pré-tenant). */
    async function trouverParTelephone(telephone) {
        const r = await queryPreTenant(
            pool,
            `SELECT u.id, u.tenant_id, u.actif, u.token_version, u.telephone_verifie, u.login_code_envoye_le, u.mfa_actif, o.deleted_at AS organisation_supprimee_le
             FROM utilisateurs u LEFT JOIN organisations o ON o.id = u.tenant_id
             WHERE u.telephone = $1 AND u.deleted_at IS NULL`,
            [telephone]
        );
        const u = r.rows[0];
        return u && u.actif && !u.organisation_supprimee_le ? u : null;
    }

    /** Génère, enregistre et envoie un code — sans rien révéler à l'appelant (mêmes réponses dans tous les cas). */
    async function envoyerNouveauCode(utilisateur, telephone) {
        // Compte protégé par la double authentification : le code WhatsApp seul ne doit JAMAIS ouvrir de session (il contournerait
        // le second facteur), donc inutile d'en envoyer un (message facturé, et un code que /verifier refusera). Aucun signal :
        // la réponse reste identique à celle d'un compte ordinaire.
        if (utilisateur.mfa_actif) return;
        const dernier = utilisateur.login_code_envoye_le ? new Date(utilisateur.login_code_envoye_le).getTime() : 0;
        if (Date.now() - dernier < DELAI_RENVOI_SECONDES * 1000) return; // trop tôt : on ne renvoie pas, sans le dire
        // Numéro jamais confirmé : 1 code par jour. Même réponse que d'habitude (rien n'est révélé), simplement aucun message de plus
        // aujourd'hui. Une fois confirmé, plus aucun plafond par numéro.
        if (!utilisateur.telephone_verifie && (await nombreCodesAujourdhui(utilisateur.id)) >= plafondsCodes().nonConfirmeParNumero) {
            console.warn(`Essai autonome : plafond quotidien atteint pour le numéro non confirmé du compte ${utilisateur.id}.`);
            return;
        }
        const { code, hash, expireLe } = genererCodeConnexion();
        await queryAvecTenant(
            pool,
            utilisateur.tenant_id,
            `UPDATE utilisateurs SET login_code_hash = $1, login_code_expire_le = $2, login_code_tentatives = 0, login_code_envoye_le = now() WHERE id = $3`,
            [hash, expireLe, utilisateur.id]
        );
        // Tracé AVANT l'envoi : un envoi qui échoue peut tout de même avoir coûté, et le plafond doit borner les tentatives.
        await logAudit(
            { query: (sql, params) => queryAvecTenant(pool, utilisateur.tenant_id, sql, params) },
            { table: 'utilisateurs', rowId: utilisateur.id, action: ACTION_CODE_ENVOYE, userId: utilisateur.id, tenantId: utilisateur.tenant_id }
        );
        try {
            await envoyerCodeConnexion(telephone, code);
        } catch (err) {
            // Non bloquant côté réponse (sinon on révélerait l'existence du compte) : le code stocké reste inutilisable sans
            // avoir été reçu, l'utilisateur redemande au bout d'une minute.
            console.error("Échec de l'envoi du code de connexion par WhatsApp :", err.message);
        }
    }

    router.get('/disponible', (req, res) => {
        res.json({ disponible: essaiAutonomeDisponible() });
    });

    /**
     * Filières de l'essai : `publiques` = proposées sur la page d'inscription ; `acceptees` = acceptées par le serveur (inclut une
     * filière « cachée », accessible seulement par son lien). L'ostréiculture suit OSTREICULTURE_ACTIF (voir ostreiculture.js).
     */
    router.get('/filieres', (req, res) => {
        const base = ['avicole', 'piscicole', 'maraicher', 'elevage'];
        const mode = modeOstreiculture();
        res.json({
            publiques: mode === 'public' ? [...base, 'ostreiculture'] : base,
            acceptees: mode === 'ferme' ? base : [...base, 'ostreiculture'],
        });
    });

    /** Ouvre un essai (ou, si le numéro a déjà un compte, envoie simplement un code de connexion). */
    router.post('/inscription', limiteurInscription, exigerDisponible, exigerCapacite, async (req, res) => {
        const nomFerme = typeof req.body.nomFerme === 'string' ? req.body.nomFerme.trim() : '';
        const telephone = normaliserTelephone(req.body.telephone);
        const source = req.body.source === 'demo' ? 'demo' : 'essai';
        // Filière choisie : aviculture (défaut, anciennes pages en cache) ou pisciculture — détermine le secteur et la démo.
        const filiere = filiereValide(req.body.filiere);
        if (!NOM_FERME_REGEX.test(nomFerme)) {
            return res.status(400).json({ erreur: 'Le nom de la ferme est requis (2 à 100 caractères).' });
        }
        if (!telephone) {
            return res.status(400).json({ erreur: 'Numéro WhatsApp invalide. Exemple : +221 77 000 00 00.' });
        }
        // Code partenaire (affiliation, facultatif ; `ref` = le paramètre d'URL du lien du partenaire). Vérifié ICI, avant la création
        // de la ferme et l'envoi du code WhatsApp : un code erroné ne doit pas faire dépenser un message. Il n'ouvre aucun avantage
        // (l'essai reste de 30 jours) : il rattache seulement la ferme au partenaire, pour sa commission sur les paiements réels.
        const codePartenaire = normaliserCodePartenaire(req.body.code_partenaire ?? req.body.ref);
        if (codePartenaire === null) {
            return res.status(400).json({ erreur: MESSAGE_CODE_INCONNU });
        }
        try {
            let partenaire = null;
            if (codePartenaire !== '') {
                partenaire = await trouverPartenaireActif(pool, codePartenaire);
                if (!partenaire) return res.status(400).json({ erreur: MESSAGE_CODE_INCONNU });
            }
            let utilisateur = await trouverParTelephone(telephone);
            if (!utilisateur) {
                try {
                    await creerFermeEssai(pool, { nomFerme, telephone, source, filiere, partenaire });
                } catch (err) {
                    // Deux inscriptions simultanées avec le même numéro : la base tranche (téléphone UNIQUE) ; la perdante
                    // continue simplement comme une connexion. Toute autre erreur remonte.
                    if (err.code !== '23505') throw err;
                }
                utilisateur = await trouverParTelephone(telephone);
            }
            if (utilisateur) await envoyerNouveauCode(utilisateur, telephone);
            res.status(202).json({ message: MESSAGE_CODE_ENVOYE(telephone) });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de l'ouverture de l'essai." });
        }
    });

    /** Demande d'un code de connexion pour un compte existant. */
    router.post('/code', limiteurCode, exigerDisponible, exigerCapacite, async (req, res) => {
        const telephone = normaliserTelephone(req.body.telephone);
        if (!telephone) {
            return res.status(400).json({ erreur: 'Numéro WhatsApp invalide. Exemple : +221 77 000 00 00.' });
        }
        try {
            const utilisateur = await trouverParTelephone(telephone);
            if (utilisateur) await envoyerNouveauCode(utilisateur, telephone);
            res.status(202).json({ message: MESSAGE_CODE_ENVOYE(telephone) });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de l'envoi du code." });
        }
    });

    /** Vérifie le code et ouvre la session (même réponse que POST /api/auth/login). */
    router.post('/verifier', limiteurVerifier, exigerDisponible, async (req, res) => {
        const telephone = normaliserTelephone(req.body.telephone);
        const code = typeof req.body.code === 'string' ? req.body.code.trim() : '';
        if (!telephone || !/^\d{6}$/.test(code)) {
            return res.status(400).json({ erreur: 'Numéro et code à 6 chiffres requis.' });
        }
        try {
            const r = await queryPreTenant(
                pool,
                `SELECT u.id, u.nom_complet, u.email, u.telephone, u.secteur_id, u.tenant_id, u.actif, u.token_version,
                        u.login_code_hash, u.login_code_expire_le, u.mfa_actif, u.telephone_verifie,
                        r.nom AS role_nom, o.nom AS organisation_nom, o.code_partenaire_saisi, o.deleted_at AS organisation_supprimee_le
                 FROM utilisateurs u JOIN roles r ON r.id = u.role_id LEFT JOIN organisations o ON o.id = u.tenant_id
                 WHERE u.telephone = $1 AND u.deleted_at IS NULL`,
                [telephone]
            );
            const user = r.rows[0];
            if (!user || !user.actif || user.organisation_supprimee_le) {
                return res.status(401).json({ erreur: MESSAGE_CODE_INVALIDE });
            }
            // Compteur ATOMIQUE, incrémenté AVANT de comparer : avec « lire puis incrémenter », N requêtes simultanées lisaient
            // toutes la même valeur et obtenaient chacune un essai de plus que le plafond (course). Ici la base décide : une seule
            // requête par place restante passe le WHERE ; les autres sont refusées sans même comparer le code.
            const essai = await queryAvecTenant(
                pool,
                user.tenant_id,
                `UPDATE utilisateurs SET login_code_tentatives = login_code_tentatives + 1
                 WHERE id = $1 AND login_code_tentatives < $2 AND login_code_hash IS NOT NULL
                 RETURNING login_code_tentatives`,
                [user.id, MAX_TENTATIVES_CODE]
            );
            const expire = user.login_code_expire_le ? new Date(user.login_code_expire_le).getTime() : 0;
            if (essai.rows.length === 0 || !user.login_code_hash || expire < Date.now()) {
                return res.status(401).json({ erreur: MESSAGE_CODE_INVALIDE });
            }
            if (!codeCorrespond(code, user.login_code_hash)) {
                // Au dernier essai raté, le code est détruit : il faut en redemander un (et attendre le délai de renvoi).
                if (essai.rows[0].login_code_tentatives >= MAX_TENTATIVES_CODE) {
                    await queryAvecTenant(pool, user.tenant_id, `UPDATE utilisateurs SET login_code_hash = NULL WHERE id = $1`, [user.id]);
                }
                return res.status(401).json({ erreur: MESSAGE_CODE_INVALIDE });
            }
            // Le bon code prouve la possession du numéro : seulement maintenant on peut dire sans rien révéler à un tiers que ce
            // compte exige son second facteur. Le code n'est pas consommé (il ne sert à rien d'autre).
            if (user.mfa_actif) {
                return res.status(403).json({ erreur: "Ce compte est protégé par la double authentification : connectez-vous avec votre adresse e-mail et votre mot de passe." });
            }

            await attachTenantConnection(req, res, pool, user.tenant_id);
            const abonnement = await req.db.query(`SELECT actif, source_inscription FROM organisation_abonnement_saas WHERE tenant_id = $1`, [user.tenant_id]);
            if (abonnement.rows.length > 0 && abonnement.rows[0].actif === false) {
                return res.status(403).json({ erreur: 'Accès suspendu pour cette organisation. Contactez le support.' });
            }
            // Code à usage unique : consommé ici, et le numéro est désormais prouvé (reçu sur WhatsApp).
            await req.db.query(
                `UPDATE utilisateurs SET login_code_hash = NULL, login_code_expire_le = NULL, login_code_tentatives = 0, telephone_verifie = TRUE WHERE id = $1`,
                [user.id]
            );

            // Première confirmation du numéro = une vraie personne vient d'ouvrir son essai : on prévient l'équipe (push + e-mail). Jamais
            // attendu ni bloquant : notifierNouvelEssai ne rejette pas, et une panne de notification ne doit pas retarder la connexion.
            if (!user.telephone_verifie) {
                let secteurs = [];
                try {
                    const s = await req.db.query(`SELECT nom FROM secteurs WHERE tenant_id = $1 AND parent_secteur_id IS NULL ORDER BY id LIMIT 3`, [user.tenant_id]);
                    secteurs = s.rows.map((x) => x.nom);
                } catch (err) {
                    console.error('Lecture des secteurs pour la notification en échec :', err);
                }
                notifierNouvelEssai({
                    nomFerme: user.organisation_nom,
                    telephone: user.telephone,
                    secteurs,
                    source: abonnement.rows[0]?.source_inscription || 'essai',
                    codePartenaire: user.code_partenaire_saisi || '',
                });
            }

            const token = signToken(user);
            await logAudit(req.db, { req, table: 'utilisateurs', rowId: user.id, action: 'LOGIN', userId: user.id, tenantId: user.tenant_id, details: { methode: 'code_whatsapp' } });
            res.json({
                token,
                utilisateur: {
                    id: user.id,
                    nom_complet: user.nom_complet,
                    email: user.email,
                    telephone: user.telephone,
                    role: user.role_nom,
                    secteur_id: user.secteur_id,
                    tenant_id: user.tenant_id,
                    organisation_nom: user.organisation_nom,
                    superviseurPlateforme: false,
                    mfaSetupRequis: false,
                },
            });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la connexion.' });
        }
    });

    /**
     * Supprime la ferme démo (« supprimable en un clic »). Soft delete du lot marqué est_demo, de ses ventes (commandes), du client
     * et du produit « démo » : ses relevés et ses coûts disparaissent des écrans avec le lot. Seules les lignes marquées est_demo
     * sont touchées — les données réelles de la ferme ne le sont jamais.
     */
    router.delete('/demo', requireAuth(pool), checkRole(['admin']), async (req, res) => {
        try {
            const tenantId = req.user.tenant_id;
            const r = await req.db.query(
                `UPDATE lots_production SET deleted_at = now() WHERE tenant_id = $1 AND est_demo = TRUE AND deleted_at IS NULL RETURNING id`,
                [tenantId]
            );
            await req.db.query(`UPDATE commandes SET deleted_at = now() WHERE tenant_id = $1 AND est_demo = TRUE AND deleted_at IS NULL`, [tenantId]);
            await req.db.query(`UPDATE clients SET deleted_at = now() WHERE tenant_id = $1 AND est_demo = TRUE AND deleted_at IS NULL`, [tenantId]);
            await req.db.query(`UPDATE produits SET deleted_at = now() WHERE tenant_id = $1 AND est_demo = TRUE AND deleted_at IS NULL`, [tenantId]);
            // Troupeau de démonstration d'un essai « Élevage » (migration-40). Tolérant si la colonne n'existe pas encore : la
            // suppression de la démo des autres filières ne doit jamais dépendre d'une migration qui ne les concerne pas.
            let animauxDemo = 0;
            try {
                animauxDemo = (await req.db.query(`UPDATE animaux SET deleted_at = now() WHERE tenant_id = $1 AND est_demo = TRUE AND deleted_at IS NULL RETURNING id`, [tenantId])).rows.length;
            } catch (err) {
                if (err.code !== '42703') throw err;
            }
            // Journalisé sur `organisations` (table de configuration, hors « saisie » dans la vue plateforme) et non sur le lot :
            // supprimer la démo n'est pas de la saisie, et ne doit pas faire passer un essai pour « activé » (activité plateforme).
            if (r.rows.length > 0 || animauxDemo > 0) {
                await logAudit(req.db, { req, table: 'organisations', rowId: tenantId, action: 'UPDATE', userId: req.user.id, tenantId, details: { action: 'suppression_demo', lots: r.rows.map((l) => l.id), animaux: animauxDemo } });
            }
            res.json({ supprimes: r.rows.length + animauxDemo });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la suppression de la démo.' });
        }
    });

    return router;
};
