const express = require('express');
const { requireAuth, checkRole } = require('../auth');
const { logAudit } = require('../audit');
const ostreiculture = require('../ostreiculture');
const { calculerBilanLot, CATEGORIES_COUT } = require('../bilanLot');

// Un utilisateur ne doit jamais accéder à un lot d'une autre organisation, quel que soit son rôle ;
// un chef de prod est en plus restreint à son propre secteur au sein de son organisation.
async function verifierAccesLot(db, lotId, user) {
    const lot = await db.query(`SELECT tenant_id, secteur_id FROM lots_production WHERE id = $1`, [lotId]);
    if (lot.rows.length === 0) return false;
    if (Number(lot.rows[0].tenant_id) !== Number(user.tenant_id)) return false;
    if (user.role === 'chef_prod' && user.secteur_id) {
        return Number(lot.rows[0].secteur_id) === Number(user.secteur_id);
    }
    return true;
}

// Essai gratuit (migration-34) : un seul lot suivi à la fois. Le lot « suivi » est le plus ancien lot en cours ; les autres
// restent consultables mais ne reçoivent plus de relevés. Rien n'est jamais supprimé. Les fermes sur mesure et Pro ne sont
// pas concernées (req.offre !== 'ESSAI') ; en consultation seule (EXPIRE), toute écriture est déjà refusée par requireAuth.
const MESSAGE_ESSAI_LOT = "Essai gratuit : un seul lot est suivi à la fois. Ce lot reste consultable ; passez en Pro pour suivre plusieurs lots.";
async function lotSuiviEssai(db, tenantId) {
    const r = await db.query(
        `SELECT id FROM lots_production WHERE tenant_id = $1 AND statut = 'EN_COURS' AND deleted_at IS NULL ORDER BY id ASC LIMIT 1`,
        [tenantId]
    );
    return r.rows.length ? Number(r.rows[0].id) : null;
}

// Identifiant unique d'un relevé, créé par le navigateur (voir migration-30) : un envoi rejoué (réponse perdue puis
// file hors ligne, ou formulaire renvoyé) n'est jamais compté deux fois. Un identifiant absent OU mal formé est
// simplement ignoré (pas de déduplication) plutôt que refusé : la file hors ligne supprime une action refusée en
// 400, et une donnée de terrain ne doit jamais se perdre à cause d'un identifiant.
const CLIENT_ID_REGEX = /^[A-Za-z0-9-]{8,64}$/;
function normaliserClientId(valeur) {
    return typeof valeur === 'string' && CLIENT_ID_REGEX.test(valeur) ? valeur : null;
}

// Espèce présente dans un bassin (Piscicole) : texte libre court. Renvoie null (vide/absent), la chaîne nettoyée,
// ou false si elle est trop longue. Un bassin change d'espèce au gré des déplacements de poissons.
const ESPECE_MAX = 100;
function normaliserEspece(valeur) {
    if (valeur === undefined || valeur === null) return null;
    const texte = String(valeur).trim();
    if (texte === '') return null;
    return texte.length > ESPECE_MAX ? false : texte;
}

// Spéculation d'un lot avicole (migration-47). Renvoie null (vide/absente), la valeur reconnue, ou false si inconnue.
const SPECULATIONS = ['CHAIR', 'POULETTE', 'PONTE', 'REPRO_CHAIR', 'REPRO_PONTE'];
function normaliserSpeculation(valeur) {
    if (valeur === undefined || valeur === null || valeur === '') return null;
    return SPECULATIONS.includes(valeur) ? valeur : false;
}
// Âge des oiseaux à l'arrivée, en semaines. Renvoie null (vide/absent), un entier de 0 à 150, ou false.
function normaliserAge(valeur) {
    if (valeur === undefined || valeur === null || String(valeur).trim() === '') return null;
    const age = Number(valeur);
    return Number.isInteger(age) && age >= 0 && age <= 150 ? age : false;
}
const MESSAGE_AGE = "L'âge à l'arrivée doit être un nombre entier de semaines, de 0 à 150.";
// Une spéculation n'a de sens que sur un secteur avicole (le secteur « Avicole » ou un de ses sous-secteurs).
async function estSecteurAvicole(db, secteurId, tenantId) {
    const r = await db.query(
        `SELECT s.nom, p.nom AS parent FROM secteurs s LEFT JOIN secteurs p ON p.id = s.parent_secteur_id WHERE s.id = $1 AND s.tenant_id = $2`,
        [secteurId, tenantId]
    );
    return r.rows.length > 0 && (r.rows[0].nom === 'Avicole' || r.rows[0].parent === 'Avicole');
}

module.exports = function productionRoutes(pool) {
    const router = express.Router();

    router.get('/secteurs', requireAuth(pool), async (req, res) => {
        const result = await req.db.query(`SELECT * FROM secteurs WHERE tenant_id = $1 ORDER BY id`, [req.user.tenant_id]);
        res.json(result.rows);
    });

    /**
     * Définit (ou retire, avec intrant_id null) l'intrant "aliment par défaut" d'un secteur — voir
     * la déduction automatique dans POST /sync ci-dessous.
     */
    router.put('/secteurs/:id/aliment-defaut', requireAuth(pool), checkRole(['chef_prod', 'comptable']), async (req, res) => {
        const intrantId = req.body.intrant_id || null;
        if (intrantId) {
            const intrantRes = await req.db.query(`SELECT id FROM intrants WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [intrantId, req.user.tenant_id]);
            if (intrantRes.rows.length === 0) return res.status(400).json({ erreur: 'Intrant invalide.' });
        }
        const result = await req.db.query(
            `UPDATE secteurs SET intrant_alimentation_id = $1 WHERE id = $2 AND tenant_id = $3 RETURNING *`,
            [intrantId, req.params.id, req.user.tenant_id]
        );
        if (result.rows.length === 0) return res.status(404).json({ erreur: 'Secteur introuvable.' });
        await logAudit(req.db, { req, table: 'secteurs', rowId: req.params.id, action: 'UPDATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { intrant_alimentation_id: intrantId } });
        res.json(result.rows[0]);
    });

    /**
     * Définit (ou retire, avec produit_id null) le produit du catalogue alimenté automatiquement
     * par le ramassage du jour d'un secteur (ex: Avicole → "Œufs (plateau de 30)") — voir la
     * conversion automatique dans POST /sync ci-dessous.
     */
    router.put('/secteurs/:id/produit-oeufs', requireAuth(pool), checkRole(['chef_prod', 'comptable']), async (req, res) => {
        const produitId = req.body.produit_id || null;
        const oeufsParPlateau = req.body.oeufs_par_plateau != null ? Number(req.body.oeufs_par_plateau) : 30;
        if (!(oeufsParPlateau > 0)) return res.status(400).json({ erreur: 'Le nombre d\'œufs par plateau doit être supérieur à zéro.' });
        if (produitId) {
            const produitRes = await req.db.query(`SELECT id FROM produits WHERE id = $1 AND tenant_id = $2`, [produitId, req.user.tenant_id]);
            if (produitRes.rows.length === 0) return res.status(400).json({ erreur: 'Produit invalide.' });
        }
        const result = await req.db.query(
            `UPDATE secteurs SET produit_oeufs_id = $1, oeufs_par_plateau = $2 WHERE id = $3 AND tenant_id = $4 RETURNING *`,
            [produitId, oeufsParPlateau, req.params.id, req.user.tenant_id]
        );
        if (result.rows.length === 0) return res.status(404).json({ erreur: 'Secteur introuvable.' });
        await logAudit(req.db, { req, table: 'secteurs', rowId: req.params.id, action: 'UPDATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { produit_oeufs_id: produitId, oeufs_par_plateau: oeufsParPlateau } });
        res.json(result.rows[0]);
    });

    // Un chef de prod ne voit que les lots de son secteur ; admin/comptable voient tout ceux de leur organisation.
    router.get('/lots', requireAuth(pool), async (req, res) => {
        try {
            const params = [req.user.tenant_id];
            let where = `l.tenant_id = $1 AND l.deleted_at IS NULL`;
            if (req.user.role === 'chef_prod' && req.user.secteur_id) {
                params.push(req.user.secteur_id);
                where += ` AND l.secteur_id = $${params.length}`;
            } else if (req.query.secteur_id) {
                params.push(req.query.secteur_id);
                where += ` AND l.secteur_id = $${params.length}`;
            }

            const result = await req.db.query(
                `SELECT l.*, s.nom as secteur_nom, p.nom as secteur_parent_nom FROM lots_production l
                 JOIN secteurs s ON l.secteur_id = s.id
                 LEFT JOIN secteurs p ON p.id = s.parent_secteur_id
                 WHERE ${where} ORDER BY l.date_demarrage DESC`,
                params
            );
            res.json(result.rows);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la récupération des lots.' });
        }
    });

    router.post('/lots', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        const { secteur_id, code_lot, quantite_initiale, date_demarrage, culture, duree_maturite_jours } = req.body;
        if (req.user.role === 'chef_prod' && req.user.secteur_id && Number(secteur_id) !== Number(req.user.secteur_id)) {
            return res.status(403).json({ erreur: 'Vous ne pouvez créer un lot que pour votre secteur.' });
        }
        const espece = normaliserEspece(req.body.espece);
        if (espece === false) return res.status(400).json({ erreur: `L'espèce ne peut pas dépasser ${ESPECE_MAX} caractères.` });
        const speculation = normaliserSpeculation(req.body.speculation);
        if (speculation === false) return res.status(400).json({ erreur: 'Spéculation inconnue.' });
        const age = normaliserAge(req.body.age_arrivee_semaines);
        if (age === false) return res.status(400).json({ erreur: MESSAGE_AGE });
        try {
            if (req.offre === 'ESSAI' && (await lotSuiviEssai(req.db, req.user.tenant_id)) !== null) {
                return res.status(402).json({
                    erreur: "Essai gratuit : un lot est déjà en cours. Clôturez-le ou passez en Pro pour suivre plusieurs lots.",
                    code: 'ESSAI_LIMITE_LOTS',
                });
            }
            const secteurRes = await req.db.query(`SELECT id FROM secteurs WHERE id = $1 AND tenant_id = $2`, [secteur_id, req.user.tenant_id]);
            if (secteurRes.rows.length === 0) return res.status(400).json({ erreur: 'Secteur invalide.' });
            const result = await req.db.query(
                `INSERT INTO lots_production (tenant_id, secteur_id, code_lot, quantite_initiale, date_demarrage, statut, culture, duree_maturite_jours, espece, cree_par, site, type_structure, origine_lot, speculation, age_arrivee_semaines)
                 VALUES ($1, $2, $3, $4, $5, 'EN_COURS', $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *`,
                [
                    req.user.tenant_id, secteur_id, code_lot, quantite_initiale, date_demarrage, culture || null, duree_maturite_jours || null, espece, req.user.id,
                    // Ostréiculture (migration-41) : facultatifs, ignorés s'ils sont hors liste.
                    String(req.body.site || '').trim().slice(0, 100) || null,
                    ostreiculture.dansListeOuNull(req.body.type_structure, ostreiculture.TYPES_STRUCTURE),
                    ostreiculture.dansListeOuNull(req.body.origine_lot, ostreiculture.ORIGINES_LOT),
                    speculation && (await estSecteurAvicole(req.db, secteur_id, req.user.tenant_id)) ? speculation : null,
                    age !== null && (await estSecteurAvicole(req.db, secteur_id, req.user.tenant_id)) ? age : null,
                ]
            );
            await logAudit(req.db, { req, table: 'lots_production', rowId: result.rows[0].id, action: 'CREATE', userId: req.user.id, tenantId: req.user.tenant_id, details: req.body });
            res.status(201).json(result.rows[0]);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la création du lot.' });
        }
    });

    // Correction de l'effectif/date de démarrage d'un lot — utile quand la valeur saisie à la
    // création était provisoire (ex. configuration d'une ferme avant d'avoir les vrais chiffres du
    // client) ou simplement une erreur de saisie. Ne touche jamais au statut (voir route dédiée
    // ci-dessous) ni à l'historique des relevés déjà enregistrés.
    router.put('/lots/:id', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        const { quantite_initiale, date_demarrage } = req.body;
        if (quantite_initiale !== undefined && !(Number(quantite_initiale) > 0)) {
            return res.status(400).json({ erreur: 'La quantité doit être un nombre positif.' });
        }
        // espece absente = inchangée ; chaîne vide = effacée (bassin vide / espèce inconnue) ; sinon remplacée.
        const especeFournie = req.body.espece !== undefined;
        const espece = normaliserEspece(req.body.espece);
        if (espece === false) return res.status(400).json({ erreur: `L'espèce ne peut pas dépasser ${ESPECE_MAX} caractères.` });
        // Même règle que l'espèce : absente = inchangée, chaîne vide = effacée.
        const speculationFournie = req.body.speculation !== undefined;
        const speculation = normaliserSpeculation(req.body.speculation);
        if (speculation === false) return res.status(400).json({ erreur: 'Spéculation inconnue.' });
        const ageFourni = req.body.age_arrivee_semaines !== undefined;
        const age = normaliserAge(req.body.age_arrivee_semaines);
        if (age === false) return res.status(400).json({ erreur: MESSAGE_AGE });
        if (!(await verifierAccesLot(req.db, req.params.id, req.user))) {
            return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
        }
        try {
            if (speculation || age !== null) {
                const lot = await req.db.query(`SELECT secteur_id FROM lots_production WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.user.tenant_id]);
                if (!(await estSecteurAvicole(req.db, lot.rows[0]?.secteur_id, req.user.tenant_id))) {
                    return res.status(400).json({ erreur: 'La spéculation et l\'âge à l\'arrivée ne concernent que les lots avicoles.' });
                }
            }
            const result = await req.db.query(
                `UPDATE lots_production SET
                    quantite_initiale = COALESCE($1, quantite_initiale),
                    date_demarrage = COALESCE($2, date_demarrage),
                    espece = CASE WHEN $3::boolean THEN $4::varchar ELSE espece END,
                    speculation = CASE WHEN $7::boolean THEN $8::varchar ELSE speculation END,
                    age_arrivee_semaines = CASE WHEN $9::boolean THEN $10::int ELSE age_arrivee_semaines END
                 WHERE id = $5 AND tenant_id = $6 AND deleted_at IS NULL RETURNING *`,
                [quantite_initiale ?? null, date_demarrage || null, especeFournie, espece, req.params.id, req.user.tenant_id, speculationFournie, speculation, ageFourni, age]
            );
            if (result.rows.length === 0) return res.status(404).json({ erreur: 'Lot introuvable.' });
            await logAudit(req.db, { req, table: 'lots_production', rowId: req.params.id, action: 'UPDATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { quantite_initiale, date_demarrage, ...(especeFournie ? { espece } : {}), ...(speculationFournie ? { speculation } : {}), ...(ageFourni ? { age_arrivee_semaines: age } : {}) } });
            res.json(result.rows[0]);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la mise à jour du lot.' });
        }
    });

    // Clôture d'un lot une fois la récolte/l'abattage effectué (ou déclaration de perte).
    router.put('/lots/:id/statut', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        const { statut } = req.body;
        const statutsValides = ['EN_COURS', 'ABATTAGE', 'TERMINE', 'PERDU'];
        if (!statutsValides.includes(statut)) {
            return res.status(400).json({ erreur: 'Statut invalide.' });
        }
        if (!(await verifierAccesLot(req.db, req.params.id, req.user))) {
            return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
        }
        try {
            const result = await req.db.query(
                `UPDATE lots_production SET statut = $1 WHERE id = $2 AND tenant_id = $3 AND deleted_at IS NULL RETURNING *`,
                [statut, req.params.id, req.user.tenant_id]
            );
            if (result.rows.length === 0) return res.status(404).json({ erreur: 'Lot introuvable.' });
            await logAudit(req.db, { req, table: 'lots_production', rowId: req.params.id, action: 'UPDATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { statut } });
            res.json(result.rows[0]);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la clôture du lot.' });
        }
    });

    /**
     * Déplacement de poissons d'un bassin à un autre (retour de Clovis, 2026-09-24 : les bassins gardent leur type,
     * ce sont les poissons qui passent d'éclosion à élevage larvaire puis prégrossissement). Ajuste l'effectif des
     * deux bassins (lots_production.quantite_initiale = « effectif actuel ») et l'espèce, puis journalise le
     * mouvement (mouvements_bassins). Toutes les vérifications passent AVANT la première écriture.
     *  - l'espèce suit les poissons : un bassin d'arrivée vide (ou sans espèce) prend celle du bassin de départ ;
     *    un bassin de départ vidé n'a plus d'espèce ;
     *  - un bassin d'arrivée qui contient déjà une AUTRE espèce la garde et la réponse porte un `avertissement`
     *    (mélange possible mais rarement voulu) — le mouvement est enregistré avec l'espèce déplacée.
     */
    router.post('/mouvements', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        // Essai gratuit : un seul bassin suivi, donc rien à déplacer entre bassins.
        if (req.offre === 'ESSAI') {
            return res.status(402).json({ erreur: 'Essai gratuit : le déplacement entre bassins est réservé à l\'offre Pro.', code: 'ESSAI_LIMITE_LOTS' });
        }
        const sourceId = Number(req.body.lot_source_id);
        const destinationId = Number(req.body.lot_destination_id);
        const quantite = Number(req.body.quantite);
        const notes = req.body.notes === undefined || req.body.notes === null ? null : String(req.body.notes).trim() || null;
        const dateMouvement = req.body.date_mouvement || new Date().toISOString().slice(0, 10);

        if (!Number.isInteger(sourceId) || !Number.isInteger(destinationId) || sourceId <= 0 || destinationId <= 0) {
            return res.status(400).json({ erreur: "Le bassin de départ et le bassin d'arrivée sont requis." });
        }
        if (sourceId === destinationId) {
            return res.status(400).json({ erreur: "Le bassin d'arrivée doit être différent du bassin de départ." });
        }
        if (!Number.isInteger(quantite) || quantite <= 0) {
            return res.status(400).json({ erreur: 'Le nombre de poissons déplacés doit être un entier positif.' });
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateMouvement))) {
            return res.status(400).json({ erreur: 'Date de déplacement invalide.' });
        }
        if (notes && notes.length > 500) {
            return res.status(400).json({ erreur: 'La note ne peut pas dépasser 500 caractères.' });
        }
        if (!(await verifierAccesLot(req.db, sourceId, req.user)) || !(await verifierAccesLot(req.db, destinationId, req.user))) {
            return res.status(403).json({ erreur: 'Ces bassins ne relèvent pas de votre secteur (ou sont introuvables).' });
        }

        const client = req.db;
        try {
            await client.query('BEGIN');
            // Verrou dans l'ordre des identifiants : deux déplacements croisés (A→B et B→A) ne peuvent pas se bloquer.
            const lots = await client.query(
                `SELECT id, code_lot, quantite_initiale, espece, statut FROM lots_production
                 WHERE id IN ($1, $2) AND tenant_id = $3 AND deleted_at IS NULL ORDER BY id FOR UPDATE`,
                [sourceId, destinationId, req.user.tenant_id]
            );
            if (lots.rows.length !== 2) {
                await client.query('ROLLBACK');
                return res.status(404).json({ erreur: 'Bassin introuvable.' });
            }
            const source = lots.rows.find((l) => Number(l.id) === sourceId);
            const destination = lots.rows.find((l) => Number(l.id) === destinationId);

            if (source.statut !== 'EN_COURS' || destination.statut !== 'EN_COURS') {
                await client.query('ROLLBACK');
                return res.status(400).json({ erreur: 'Un bassin clôturé ne peut ni donner ni recevoir de poissons.' });
            }
            const effectifSource = Number(source.quantite_initiale);
            const effectifDestination = Number(destination.quantite_initiale);
            if (quantite > effectifSource) {
                await client.query('ROLLBACK');
                return res.status(400).json({ erreur: `Le bassin ${source.code_lot} ne contient que ${effectifSource} poisson(s) : impossible d'en déplacer ${quantite}.` });
            }

            const nouvelEffectifSource = effectifSource - quantite;
            const nouvelEffectifDestination = effectifDestination + quantite;
            const especeDeplacee = source.espece || null;
            const especeSource = nouvelEffectifSource === 0 ? null : source.espece || null;
            let especeDestination = destination.espece || null;
            let avertissement = null;
            if (effectifDestination === 0 || !especeDestination) {
                especeDestination = especeDeplacee || especeDestination;
            } else if (especeDeplacee && especeDeplacee.toLowerCase() !== especeDestination.toLowerCase()) {
                avertissement = `Le bassin ${destination.code_lot} contenait déjà de l'espèce « ${especeDestination} » : elle est conservée alors que vous y avez ajouté « ${especeDeplacee} ».`;
            }

            await client.query(`UPDATE lots_production SET quantite_initiale = $1, espece = $2 WHERE id = $3`, [nouvelEffectifSource, especeSource, source.id]);
            await client.query(`UPDATE lots_production SET quantite_initiale = $1, espece = $2 WHERE id = $3`, [nouvelEffectifDestination, especeDestination, destination.id]);
            const mouvement = await client.query(
                `INSERT INTO mouvements_bassins (tenant_id, lot_source_id, lot_destination_id, quantite, espece, date_mouvement, effectif_source_apres, effectif_destination_apres, notes, cree_par)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
                [req.user.tenant_id, source.id, destination.id, quantite, especeDeplacee, dateMouvement, nouvelEffectifSource, nouvelEffectifDestination, notes, req.user.id]
            );
            await client.query('COMMIT');

            await logAudit(req.db, {
                req,
                table: 'mouvements_bassins',
                rowId: mouvement.rows[0].id,
                action: 'CREATE',
                userId: req.user.id,
                tenantId: req.user.tenant_id,
                details: { de: source.code_lot, vers: destination.code_lot, quantite, espece: especeDeplacee, date: dateMouvement },
            });
            res.status(201).json({
                mouvement: mouvement.rows[0],
                source: { id: source.id, code_lot: source.code_lot, quantite: nouvelEffectifSource, espece: especeSource },
                destination: { id: destination.id, code_lot: destination.code_lot, quantite: nouvelEffectifDestination, espece: especeDestination },
                avertissement,
            });
        } catch (err) {
            await client.query('ROLLBACK').catch(() => {});
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors du déplacement des poissons.' });
        }
    });

    // Historique des déplacements (les plus récents d'abord). Un chef de prod ne voit que ceux qui touchent son secteur.
    router.get('/mouvements', requireAuth(pool), async (req, res) => {
        try {
            const limite = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
            const params = [req.user.tenant_id];
            let where = 'm.tenant_id = $1';
            if (req.user.role === 'chef_prod' && req.user.secteur_id) {
                params.push(req.user.secteur_id);
                where += ` AND (ls.secteur_id = $${params.length} OR ld.secteur_id = $${params.length})`;
            }
            if (req.query.lot_id) {
                params.push(Number(req.query.lot_id));
                where += ` AND (m.lot_source_id = $${params.length} OR m.lot_destination_id = $${params.length})`;
            }
            params.push(limite);
            const result = await req.db.query(
                `SELECT m.*, ls.code_lot AS source_code, ld.code_lot AS destination_code,
                        ss.nom AS source_secteur, sd.nom AS destination_secteur, u.nom_complet AS auteur
                 FROM mouvements_bassins m
                 JOIN lots_production ls ON ls.id = m.lot_source_id
                 JOIN lots_production ld ON ld.id = m.lot_destination_id
                 JOIN secteurs ss ON ss.id = ls.secteur_id
                 JOIN secteurs sd ON sd.id = ld.secteur_id
                 LEFT JOIN utilisateurs u ON u.id = m.cree_par
                 WHERE ${where}
                 ORDER BY m.date_mouvement DESC, m.id DESC
                 LIMIT $${params.length}`,
                params
            );
            res.json(result.rows);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de la récupération de l'historique des déplacements." });
        }
    });

    router.get('/releves', requireAuth(pool), async (req, res) => {
        const { lot_id } = req.query;

        if (lot_id) {
            if (!(await verifierAccesLot(req.db, lot_id, req.user))) {
                return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
            }
            const result = await req.db.query(
                `SELECT * FROM releves_journaliers WHERE lot_id = $1 ORDER BY date_releve DESC LIMIT 100`,
                [lot_id]
            );
            return res.json(result.rows);
        }

        // Pas de lot_id précis : un chef de prod ne doit voir que les relevés de son propre secteur.
        if (req.user.role === 'chef_prod' && req.user.secteur_id) {
            const result = await req.db.query(
                `SELECT r.* FROM releves_journaliers r JOIN lots_production l ON r.lot_id = l.id
                 WHERE l.tenant_id = $1 AND l.secteur_id = $2 ORDER BY r.date_releve DESC LIMIT 100`,
                [req.user.tenant_id, req.user.secteur_id]
            );
            return res.json(result.rows);
        }

        const result = await req.db.query(
            `SELECT r.* FROM releves_journaliers r JOIN lots_production l ON r.lot_id = l.id
             WHERE l.tenant_id = $1 ORDER BY r.date_releve DESC LIMIT 100`,
            [req.user.tenant_id]
        );
        res.json(result.rows);
    });

    /**
     * Route critique pour la PWA : synchronisation des relevés saisis hors-ligne.
     * Le front envoie le tableau accumulé dans la file locale (localStorage/IndexedDB).
     */
    router.post('/sync', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        const { releves } = req.body;
        if (!releves || !Array.isArray(releves)) {
            return res.status(400).json({ erreur: 'Format de données invalide' });
        }

        const client = req.db;
        let doublonsIgnores = 0;
        try {
            await client.query('BEGIN');
            const lotSuivi = req.offre === 'ESSAI' ? await lotSuiviEssai(req.db, req.user.tenant_id) : null;

            for (const releve of releves) {
                if (!(await verifierAccesLot(req.db, releve.lot_id, req.user))) {
                    throw { statut: 403, message: `Le lot ${releve.lot_id} ne relève pas de votre secteur.` };
                }
                // 402 (et pas 403 : la file hors ligne prendrait un 403 pour une session expirée et s'arrêterait).
                if (req.offre === 'ESSAI' && Number(releve.lot_id) !== lotSuivi) {
                    throw { statut: 402, message: MESSAGE_ESSAI_LOT };
                }

                // Nombres d'éléments (colonnes INT) : ramenés à un entier ≥ 0 plutôt que de laisser PostgreSQL rejeter
                // « 2.5 » et faire échouer TOUT le lot de relevés — une donnée de terrain ne doit jamais se perdre pour ça.
                const mortalite = Math.max(0, Math.round(Number(releve.mortalite) || 0));
                const oeufsCollectes = releve.oeufs_collectes ? Math.max(0, Math.round(Number(releve.oeufs_collectes) || 0)) : null;

                // Relevé déjà reçu (même bassin + même identifiant du navigateur) : on saute TOUS ses effets (effectif, stock
                // d'aliment, œufs), sinon ils seraient comptés deux fois. Vérification explicite d'abord (comportement
                // identique partout), puis ON CONFLICT DO NOTHING pour le cas de deux envois simultanés : sous PostgreSQL,
                // le perdant n'obtient alors aucune ligne en retour et est ignoré à son tour.
                const clientId = normaliserClientId(releve.client_id);
                if (clientId) {
                    const dejaRecu = await client.query(`SELECT id FROM releves_journaliers WHERE lot_id = $1 AND client_id = $2`, [releve.lot_id, clientId]);
                    if (dejaRecu.rows.length > 0) {
                        doublonsIgnores += 1;
                        continue;
                    }
                }
                const insertion = await client.query(
                    `INSERT INTO releves_journaliers
                     (lot_id, utilisateur_id, date_releve, mortalite, conso_aliment_kg, poids_moyen_g, taille_moyenne_cm, temperature_eau, ph_eau, intrants_utilises, quantite_recoltee_kg, oeufs_collectes, notes, est_synchronise, client_id, salinite_ppt, naissain_capte, nb_mesures, entretien)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, TRUE, $14, $15, $16, $17, $18)
                     ON CONFLICT (lot_id, client_id) DO NOTHING
                     RETURNING id`,
                    [
                        releve.lot_id,
                        req.user.id,
                        releve.date_releve,
                        mortalite,
                        releve.conso_aliment_kg || 0,
                        releve.poids_moyen_g || 0,
                        releve.taille_moyenne_cm || null,
                        releve.temperature_eau || null,
                        releve.ph_eau || null,
                        releve.intrants_utilises || null,
                        releve.quantite_recoltee_kg || null,
                        oeufsCollectes || null,
                        releve.notes || null,
                        clientId,
                        // Ostréiculture (migration-41)
                        ostreiculture.nombreOuNull(releve.salinite_ppt),
                        ostreiculture.entierOuNull(releve.naissain_capte),
                        ostreiculture.entierOuNull(releve.nb_mesures),
                        ostreiculture.normaliserEntretien(releve.entretien),
                    ]
                );
                if (insertion.rows.length === 0) {
                    doublonsIgnores += 1;
                    continue;
                }

                // La mortalité saisie est déduite de l'effectif du bassin (« effectif actuel »). Jamais en dessous de 0 :
                // un chiffre de mortalité supérieur à l'effectif (faute de frappe) ne doit ni bloquer le relevé ni rendre
                // l'effectif négatif. (« + valeur négative » plutôt que « - $1 » : pg-mem inverse le signe de « - $param ».)
                if (mortalite > 0) {
                    await client.query(
                        `UPDATE lots_production SET quantite_initiale = GREATEST(quantite_initiale + $1, 0) WHERE id = $2`,
                        [-mortalite, releve.lot_id]
                    );
                }

                // Déduction automatique du stock d'intrants (aliment) — best-effort, jamais bloquant :
                // un relevé de terrain (souvent saisi hors ligne) ne doit jamais échouer à cause d'une
                // histoire de stock. Ne s'applique que si le secteur du lot a un "aliment par défaut"
                // configuré (routes/intrants.js) ; le stock peut devenir négatif (signal à
                // investiguer) plutôt que de bloquer.
                if (releve.conso_aliment_kg > 0) {
                    // Aliment du secteur du lot (ex. "Éclosion", "Élevage larvaire", "Pregrossissement" :
                    // trois types de bassin = trois aliments différents utilisés le même jour), à défaut
                    // celui de son secteur parent (ex. "Piscicole") — jamais l'inverse, pour qu'un type de
                    // bassin puisse toujours avoir SON aliment sans toucher aux autres.
                    const secteurRes = await client.query(
                        `SELECT COALESCE(s.intrant_alimentation_id, p.intrant_alimentation_id) AS intrant_alimentation_id
                         FROM lots_production l
                         JOIN secteurs s ON s.id = l.secteur_id
                         LEFT JOIN secteurs p ON p.id = s.parent_secteur_id
                         WHERE l.id = $1`,
                        [releve.lot_id]
                    );
                    const intrantAlimentationId = secteurRes.rows[0]?.intrant_alimentation_id;
                    if (intrantAlimentationId) {
                        await client.query(`UPDATE intrants SET quantite_stock = quantite_stock - $1 WHERE id = $2`, [releve.conso_aliment_kg, intrantAlimentationId]);
                        await client.query(
                            `INSERT INTO mouvements_intrants (intrant_id, type, quantite, motif, lot_id, cree_par)
                             VALUES ($1, 'SORTIE', $2, 'RELEVE_JOURNALIER', $3, $4)`,
                            [intrantAlimentationId, releve.conso_aliment_kg, releve.lot_id, req.user.id]
                        );
                    }
                }

                // Alimentation automatique du stock vendable (ramassage — ex: œufs Avicole) — même
                // philosophie best-effort/non-bloquante que la déduction d'aliment ci-dessus. Le reste
                // non conditionné (< 1 plateau) est reporté sur le secteur pour ne jamais perdre
                // d'œufs à l'arrondi (45 œufs avec un plateau de 30 = +1 plateau en stock, 15 reportés).
                if (oeufsCollectes > 0) {
                    const secteurOeufsRes = await client.query(
                        `SELECT s.id AS secteur_id, s.produit_oeufs_id, s.oeufs_par_plateau, s.oeufs_non_conditionnes
                         FROM lots_production l JOIN secteurs s ON s.id = l.secteur_id WHERE l.id = $1`,
                        [releve.lot_id]
                    );
                    const secteurOeufs = secteurOeufsRes.rows[0];
                    if (secteurOeufs?.produit_oeufs_id) {
                        const parPlateau = Number(secteurOeufs.oeufs_par_plateau) || 30;
                        const totalOeufs = Number(secteurOeufs.oeufs_non_conditionnes || 0) + oeufsCollectes;
                        const plateauxComplets = Math.floor(totalOeufs / parPlateau);
                        const reste = totalOeufs % parPlateau;
                        if (plateauxComplets > 0) {
                            await client.query(
                                `UPDATE stocks SET quantite_disponible = quantite_disponible + $1, derniere_mise_a_jour = CURRENT_TIMESTAMP WHERE produit_id = $2`,
                                [plateauxComplets, secteurOeufs.produit_oeufs_id]
                            );
                        }
                        await client.query(`UPDATE secteurs SET oeufs_non_conditionnes = $1 WHERE id = $2`, [reste, secteurOeufs.secteur_id]);
                    }
                }
            }

            await client.query('COMMIT');
            await logAudit(req.db, { req, table: 'releves_journaliers', action: 'CREATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { count: releves.length } });
            res.status(200).json({
                message:
                    doublonsIgnores > 0
                        ? `${releves.length} relevé(s) traité(s) dont ${doublonsIgnores} déjà reçu(s) (ignoré(s), aucun doublon créé).`
                        : `${releves.length} relevé(s) synchronisé(s) avec succès.`,
                doublons_ignores: doublonsIgnores,
            });
        } catch (err) {
            await client.query('ROLLBACK');
            if (err.statut) return res.status(err.statut).json({ erreur: err.message });
            console.error('Erreur de synchronisation:', err);
            res.status(500).json({ erreur: 'Échec de la synchronisation des données de production.' });
        }
    });

    // ---- Module Ostréiculture (migration-41) : récoltes à la douzaine et synthèse d'une structure suivie ----------------------
    // Le lot doit appartenir au secteur « Ostréiculture » ; une récolte retire les huîtres de l'effectif de la structure
    // (comme la mortalité), et sa suppression les y remet.
    async function chargerLotOstreicole(db, lotId, tenantId) {
        const r = await db.query(
            `SELECT l.id, l.code_lot, l.statut, l.quantite_initiale, l.date_demarrage, s.nom AS secteur_nom
             FROM lots_production l JOIN secteurs s ON s.id = l.secteur_id
             WHERE l.id = $1 AND l.tenant_id = $2 AND l.deleted_at IS NULL`,
            [lotId, tenantId]
        );
        return r.rows[0] || null;
    }

    router.get('/lots/:id/recoltes', requireAuth(pool), async (req, res) => {
        try {
            if (!(await verifierAccesLot(req.db, req.params.id, req.user))) {
                return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
            }
            const r = await req.db.query(
                `SELECT * FROM recoltes_ostreicoles WHERE lot_id = $1 AND tenant_id = $2 AND deleted_at IS NULL ORDER BY date_recolte DESC, id DESC`,
                [req.params.id, req.user.tenant_id]
            );
            res.json(r.rows);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la récupération des récoltes.' });
        }
    });

    router.post('/lots/:id/recoltes', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        const lotId = Number(req.params.id);
        if (!(await verifierAccesLot(req.db, lotId, req.user))) {
            return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
        }
        try {
            const lot = await chargerLotOstreicole(req.db, lotId, req.user.tenant_id);
            if (!lot) return res.status(404).json({ erreur: 'Lot introuvable.' });
            if (lot.secteur_nom !== ostreiculture.SECTEUR_OSTREICULTURE) {
                return res.status(400).json({ erreur: "Les récoltes à la douzaine concernent les structures d'ostréiculture." });
            }
            if (lot.statut !== 'EN_COURS') {
                return res.status(400).json({ erreur: 'Cette structure est clôturée : aucune récolte ne peut y être ajoutée.' });
            }

            let douzaines = ostreiculture.nombreOuNull(req.body.douzaines);
            let nombre = ostreiculture.entierOuNull(req.body.nombre);
            if (douzaines === null && nombre === null) {
                return res.status(400).json({ erreur: 'Indiquez la quantité récoltée (en douzaines ou en nombre).' });
            }
            if (nombre === null) nombre = Math.round(douzaines * 12);
            if (douzaines === null) douzaines = Math.round((nombre / 12) * 100) / 100;
            if (!(nombre > 0)) return res.status(400).json({ erreur: 'La quantité récoltée doit être supérieure à zéro.' });

            const dateRecolte = String(req.body.date_recolte || new Date().toISOString().slice(0, 10)).slice(0, 10);
            const destination = ostreiculture.dansListeOuNull(req.body.destination, ostreiculture.DESTINATIONS_RECOLTE) || 'FRAIS';
            const kg = ostreiculture.nombreOuNull(req.body.kg);
            const calibres = [0, 1, 2, 3].map((i) => ostreiculture.entierOuNull(req.body[`calibre_${i}`]));
            const notes = req.body.notes ? String(req.body.notes).slice(0, 300) : null;

            const ins = await req.db.query(
                `INSERT INTO recoltes_ostreicoles (tenant_id, lot_id, date_recolte, douzaines, nombre, kg, calibre_0, calibre_1, calibre_2, calibre_3, destination, notes, cree_par)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
                [req.user.tenant_id, lotId, dateRecolte, douzaines, nombre, kg, ...calibres, destination, notes, req.user.id]
            );
            // Les huîtres récoltées quittent la structure ; jamais sous zéro (une estimation trop haute ne doit rien bloquer).
            await req.db.query(`UPDATE lots_production SET quantite_initiale = GREATEST(quantite_initiale + $1, 0) WHERE id = $2`, [-nombre, lotId]);
            await logAudit(req.db, { req, table: 'recoltes_ostreicoles', rowId: ins.rows[0].id, action: 'CREATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { lot_id: lotId, douzaines, nombre, destination } });
            const reponse = { ...ins.rows[0] };
            if (nombre > Number(lot.quantite_initiale)) {
                reponse.avertissement = `Vous avez récolté plus d'huîtres (${nombre}) qu'il n'en restait dans la structure (${lot.quantite_initiale}) : l'effectif est ramené à zéro.`;
            }
            res.status(201).json(reponse);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de l'enregistrement de la récolte." });
        }
    });

    router.delete('/lots/:id/recoltes/:recolteId', requireAuth(pool), checkRole(['chef_prod']), async (req, res) => {
        const lotId = Number(req.params.id);
        if (!(await verifierAccesLot(req.db, lotId, req.user))) {
            return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
        }
        try {
            const r = await req.db.query(
                `UPDATE recoltes_ostreicoles SET deleted_at = now() WHERE id = $1 AND lot_id = $2 AND tenant_id = $3 AND deleted_at IS NULL RETURNING id, nombre`,
                [req.params.recolteId, lotId, req.user.tenant_id]
            );
            if (r.rows.length === 0) return res.status(404).json({ erreur: 'Récolte introuvable.' });
            await req.db.query(`UPDATE lots_production SET quantite_initiale = quantite_initiale + $1 WHERE id = $2`, [r.rows[0].nombre, lotId]);
            await logAudit(req.db, { req, table: 'recoltes_ostreicoles', rowId: r.rows[0].id, action: 'DELETE', userId: req.user.id, tenantId: req.user.tenant_id, details: { lot_id: lotId, nombre: r.rows[0].nombre } });
            res.status(204).end();
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la suppression de la récolte.' });
        }
    });

    // Synthèse d'une structure : effectif de départ reconstitué (actuel + mortalité + récolté), mortalité cumulée, rendement,
    // dernières mesures. Calculée à la demande, rien n'est stocké en double.
    router.get('/lots/:id/ostreiculture', requireAuth(pool), async (req, res) => {
        const lotId = Number(req.params.id);
        if (!(await verifierAccesLot(req.db, lotId, req.user))) {
            return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
        }
        try {
            const lot = await chargerLotOstreicole(req.db, lotId, req.user.tenant_id);
            if (!lot) return res.status(404).json({ erreur: 'Lot introuvable.' });
            if (lot.secteur_nom !== ostreiculture.SECTEUR_OSTREICULTURE) {
                return res.status(400).json({ erreur: "Cette synthèse concerne les structures d'ostréiculture." });
            }
            const morts = await req.db.query(`SELECT COALESCE(SUM(mortalite), 0)::int AS n FROM releves_journaliers WHERE lot_id = $1`, [lotId]);
            const recoltes = await req.db.query(
                `SELECT COALESCE(SUM(nombre), 0)::int AS nombre, COALESCE(SUM(douzaines), 0) AS douzaines
                 FROM recoltes_ostreicoles WHERE lot_id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
                [lotId, req.user.tenant_id]
            );
            const derniers = await req.db.query(
                `SELECT taille_moyenne_cm, salinite_ppt, temperature_eau FROM releves_journaliers WHERE lot_id = $1 ORDER BY date_releve DESC, id DESC LIMIT 30`,
                [lotId]
            );
            const premier = (champ) => {
                const ligne = derniers.rows.find((r) => r[champ] !== null && r[champ] !== undefined && Number(r[champ]) > 0);
                return ligne ? Number(ligne[champ]) : null;
            };
            const effectifActuel = Number(lot.quantite_initiale);
            const mortaliteTotale = Number(morts.rows[0].n);
            const recolteNombre = Number(recoltes.rows[0].nombre);
            const effectifDepart = effectifActuel + mortaliteTotale + recolteNombre;
            const pct = (n) => (effectifDepart > 0 ? Math.round((n / effectifDepart) * 1000) / 10 : null);
            // DATE renvoyée par le pilote PostgreSQL : un objet Date (jamais une chaîne), d'où la conversion explicite.
            const debut = new Date(lot.date_demarrage instanceof Date ? lot.date_demarrage.toISOString().slice(0, 10) : String(lot.date_demarrage).slice(0, 10));
            res.json({
                lot_id: lotId,
                effectif_actuel: effectifActuel,
                effectif_depart: effectifDepart,
                mortalite_totale: mortaliteTotale,
                mortalite_pct: pct(mortaliteTotale),
                recolte_nombre: recolteNombre,
                recolte_douzaines: Math.round(Number(recoltes.rows[0].douzaines) * 100) / 100,
                rendement_pct: pct(recolteNombre),
                jours_depuis_mise_a_l_eau: Math.max(0, Math.floor((Date.now() - debut.getTime()) / 86400000)),
                taille_moyenne_cm: premier('taille_moyenne_cm'),
                salinite_ppt: premier('salinite_ppt'),
                temperature_eau: premier('temperature_eau'),
            });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors du calcul de la synthèse.' });
        }
    });

    // FCR = aliment consommé (kg) / gain de poids produit (kg) — indicateur clé Avicole/Piscicole
    router.get('/lots/:id/fcr', requireAuth(pool), async (req, res) => {
        try {
            const lot = await req.db.query(`SELECT * FROM lots_production WHERE id = $1 AND tenant_id = $2`, [req.params.id, req.user.tenant_id]);
            if (lot.rows.length === 0) return res.status(404).json({ erreur: 'Lot introuvable.' });
            if (!(await verifierAccesLot(req.db, req.params.id, req.user))) {
                return res.status(403).json({ erreur: 'Ce lot ne relève pas de votre secteur.' });
            }

            const releves = await req.db.query(
                `SELECT * FROM releves_journaliers WHERE lot_id = $1 ORDER BY date_releve ASC`,
                [req.params.id]
            );

            const totalAliment = releves.rows.reduce((s, r) => s + Number(r.conso_aliment_kg || 0), 0);
            const dernierPoids = releves.rows.length ? Number(releves.rows[releves.rows.length - 1].poids_moyen_g || 0) : 0;
            const effectifRestant = Number(lot.rows[0].quantite_initiale || 0);
            const gainKg = (dernierPoids * effectifRestant) / 1000;
            const fcr = gainKg > 0 ? totalAliment / gainKg : null;

            res.json({
                lot_id: Number(req.params.id),
                total_aliment_kg: totalAliment,
                poids_moyen_g: dernierPoids,
                effectif_restant: effectifRestant,
                fcr: fcr ? Number(fcr.toFixed(2)) : null,
            });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors du calcul du FCR.' });
        }
    });

    // ---- Bilan par lot (migration-36) : ventes rattachées, aliment valorisé, autres coûts, marge --------------------------
    // Réservé à l'administrateur et au comptable : ce sont des montants (ventes, coûts, marge), pas des relevés de terrain.
    async function chargerLot(req, res) {
        const lot = await req.db.query(`SELECT * FROM lots_production WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [req.params.id, req.user.tenant_id]);
        if (lot.rows.length === 0) {
            res.status(404).json({ erreur: 'Lot introuvable.' });
            return null;
        }
        return lot.rows[0];
    }

    router.get('/lots/:id/bilan', requireAuth(pool), checkRole(['comptable']), async (req, res) => {
        try {
            const lot = await chargerLot(req, res);
            if (!lot) return;
            res.json(await calculerBilanLot(req.db, lot));
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors du calcul du bilan du lot.' });
        }
    });

    router.put('/lots/:id/prix-aliment', requireAuth(pool), checkRole(['comptable']), async (req, res) => {
        const brut = req.body.prix_aliment_kg;
        const efface = brut === null || brut === '' || brut === undefined;
        const prix = efface ? null : Number(brut);
        if (!efface && (!Number.isFinite(prix) || prix < 0 || prix > 1000000)) {
            return res.status(400).json({ erreur: "Le prix du kg d'aliment doit être un nombre positif." });
        }
        try {
            const lot = await chargerLot(req, res);
            if (!lot) return;
            await req.db.query(`UPDATE lots_production SET prix_aliment_kg = $1 WHERE id = $2 AND tenant_id = $3`, [prix, lot.id, req.user.tenant_id]);
            await logAudit(req.db, { req, table: 'lots_production', rowId: lot.id, action: 'UPDATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { prix_aliment_kg: prix } });
            res.json({ prix_aliment_kg: prix });
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de l'enregistrement du prix de l'aliment." });
        }
    });

    router.post('/lots/:id/couts', requireAuth(pool), checkRole(['comptable']), async (req, res) => {
        const { categorie } = req.body;
        const montant = Number(req.body.montant);
        const libelle = typeof req.body.libelle === 'string' ? req.body.libelle.trim() : '';
        const dateCout = typeof req.body.date_cout === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date_cout) ? req.body.date_cout : new Date().toISOString().slice(0, 10);
        if (!CATEGORIES_COUT.includes(categorie)) return res.status(400).json({ erreur: 'Catégorie de coût invalide.' });
        if (!Number.isFinite(montant) || montant < 0 || montant > 1000000000000) return res.status(400).json({ erreur: 'Le montant doit être un nombre positif.' });
        if (libelle.length > 150 || /[<>]/.test(libelle)) return res.status(400).json({ erreur: 'Libellé invalide (150 caractères max, sans < ni >).' });
        try {
            const lot = await chargerLot(req, res);
            if (!lot) return;
            const result = await req.db.query(
                `INSERT INTO couts_lot (tenant_id, lot_id, categorie, libelle, montant, date_cout, cree_par)
                 VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id, categorie, libelle, montant, date_cout`,
                [req.user.tenant_id, lot.id, categorie, libelle || null, montant, dateCout, req.user.id]
            );
            await logAudit(req.db, { req, table: 'couts_lot', rowId: result.rows[0].id, action: 'CREATE', userId: req.user.id, tenantId: req.user.tenant_id, details: { lot_id: lot.id, categorie, montant } });
            res.status(201).json(result.rows[0]);
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: "Erreur lors de l'enregistrement du coût." });
        }
    });

    router.delete('/lots/:id/couts/:coutId', requireAuth(pool), checkRole(['comptable']), async (req, res) => {
        try {
            const r = await req.db.query(
                `UPDATE couts_lot SET deleted_at = now() WHERE id = $1 AND lot_id = $2 AND tenant_id = $3 AND deleted_at IS NULL RETURNING id`,
                [req.params.coutId, req.params.id, req.user.tenant_id]
            );
            if (r.rows.length === 0) return res.status(404).json({ erreur: 'Coût introuvable.' });
            await logAudit(req.db, { req, table: 'couts_lot', rowId: r.rows[0].id, action: 'DELETE', userId: req.user.id, tenantId: req.user.tenant_id });
            res.status(204).end();
        } catch (err) {
            console.error(err);
            res.status(500).json({ erreur: 'Erreur lors de la suppression du coût.' });
        }
    });

    return router;
};
