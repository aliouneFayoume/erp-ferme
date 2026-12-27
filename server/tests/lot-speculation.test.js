const fs = require('fs');
const path = require('path');
const vm = require('vm');
const request = require('supertest');
const { createTestPool, buildApp, seedRolesEtSecteurs, creerOrganisation, creerUtilisateurEtToken } = require('./helpers/testApp');

// Retour d'un vétérinaire, président de l'IPAS (2026-12) : distinguer les spéculations avicoles.
describe('lots avicoles — spéculation', () => {
    let pool;
    let app;
    let tenantId;
    let token;
    let avicole;
    let piscicole;

    const creerSecteur = async (nom) => (await pool.query(`INSERT INTO secteurs (tenant_id, nom) VALUES ($1, $2) RETURNING id`, [tenantId, nom])).rows[0].id;
    const creerLot = (corps = {}) =>
        request(app)
            .post('/api/production/lots')
            .set('Authorization', `Bearer ${token}`)
            .send({ secteur_id: avicole, code_lot: `AVI-${Math.floor(Math.random() * 100000)}`, quantite_initiale: 500, date_demarrage: '2026-12-01', ...corps });
    const modifierLot = (id, corps) => request(app).put(`/api/production/lots/${id}`).set('Authorization', `Bearer ${token}`).send(corps);

    beforeEach(async () => {
        pool = createTestPool();
        await seedRolesEtSecteurs(pool);
        tenantId = await creerOrganisation(pool, 'Ferme Ponte Test');
        avicole = await creerSecteur('Avicole');
        piscicole = await creerSecteur('Piscicole');
        token = await creerUtilisateurEtToken(pool, { role: 'admin', tenant_id: tenantId });
        app = buildApp(pool, ['production']);
    });

    afterEach(async () => {
        await pool.end();
    });

    test.each(['CHAIR', 'POULETTE', 'PONTE', 'REPRO_CHAIR', 'REPRO_PONTE'])('un lot est créé avec la spéculation %s', async (speculation) => {
        const res = await creerLot({ speculation });
        expect(res.status).toBe(201);
        expect(res.body.speculation).toBe(speculation);
    });

    test('la spéculation est facultative', async () => {
        const res = await creerLot();
        expect(res.status).toBe(201);
        expect(res.body.speculation).toBeNull();
    });

    test('une spéculation inconnue est refusée', async () => {
        expect((await creerLot({ speculation: 'DINDON' })).status).toBe(400);
    });

    test('elle est ignorée à la création hors aviculture, et refusée à la modification', async () => {
        const res = await creerLot({ secteur_id: piscicole, speculation: 'PONTE' });
        expect(res.status).toBe(201);
        expect(res.body.speculation).toBeNull();
        expect((await modifierLot(res.body.id, { speculation: 'PONTE' })).status).toBe(400);
    });

    test("l'âge à l'arrivée : enregistré (0 compris), modifiable, effaçable", async () => {
        const res = await creerLot({ age_arrivee_semaines: '18' });
        expect(res.body.age_arrivee_semaines).toBe(18);
        expect((await creerLot({ age_arrivee_semaines: 0 })).body.age_arrivee_semaines).toBe(0);
        expect((await modifierLot(res.body.id, { quantite_initiale: 490 })).body.age_arrivee_semaines).toBe(18);
        expect((await modifierLot(res.body.id, { age_arrivee_semaines: '19' })).body.age_arrivee_semaines).toBe(19);
        expect((await modifierLot(res.body.id, { age_arrivee_semaines: '' })).body.age_arrivee_semaines).toBeNull();
    });

    test.each([-1, 151, 2.5, 'dix'])("un âge invalide (%s) est refusé", async (age) => {
        expect((await creerLot({ age_arrivee_semaines: age })).status).toBe(400);
    });

    test('modification : ajoutée, conservée si absente, effacée par une chaîne vide', async () => {
        const { body: lot } = await creerLot();
        expect((await modifierLot(lot.id, { speculation: 'PONTE' })).body.speculation).toBe('PONTE');
        expect((await modifierLot(lot.id, { quantite_initiale: 480 })).body.speculation).toBe('PONTE');
        expect((await modifierLot(lot.id, { speculation: '' })).body.speculation).toBeNull();
    });
});

describe('écran Production — calculs par spéculation', () => {
    const contexte = { window: { Views: {} } };
    vm.createContext(contexte);
    const source = fs.readFileSync(path.join(__dirname, '..', '..', 'web', 'js', 'views', 'production.js'), 'utf8');
    vm.runInContext(`${source}\n;window.calculs = { tauxDePonte, semaineDepuisDemarrage, saisitDesOeufs, suitLeFcr, ageEnSemaines, libelleAchatOiseaux };`, contexte);
    const { tauxDePonte, semaineDepuisDemarrage, saisitDesOeufs, suitLeFcr, ageEnSemaines, libelleAchatOiseaux } = contexte.window.calculs;

    test("achat des oiseaux : poussins avant 8 semaines, poulettes ensuite ; sans âge, selon la spéculation", () => {
        expect([0, 7, 8, 18].map((a) => libelleAchatOiseaux('PONTE', a))).toEqual(['Poussins', 'Poussins', 'Poulettes', 'Poulettes']);
        expect(libelleAchatOiseaux('PONTE', null)).toBe('Poussins ou poulettes');
        expect(libelleAchatOiseaux('REPRO_CHAIR', undefined)).toBe('Poussins ou poulettes');
        expect(['CHAIR', 'POULETTE', null].map((s) => libelleAchatOiseaux(s, null))).toEqual(['Poussins', 'Poussins', 'Poussins']);
    });

    test("âge : arrivée + semaines écoulées, null si non indiqué (0 est un âge valide)", () => {
        expect(ageEnSemaines(18, '2026-12-01', '2026-12-01')).toBe(18);
        expect(ageEnSemaines(18, '2026-12-01', '2026-12-15')).toBe(20);
        expect(ageEnSemaines(0, '2026-12-01', '2026-12-03')).toBe(0);
        expect(ageEnSemaines(null, '2026-12-01', '2026-12-15')).toBeNull();
    });

    test('taux de ponte : saisies d’un même jour additionnées, moyenne des 7 derniers jours saisis', () => {
        const releves = [
            { date_releve: '2026-12-10', oeufs_collectes: 200 },
            { date_releve: '2026-12-10', oeufs_collectes: 220 },
            { date_releve: '2026-12-09', oeufs_collectes: 400 },
            { date_releve: '2026-12-08', oeufs_collectes: null },
        ];
        expect(tauxDePonte(releves, 500)).toEqual({ dernier: 84, date: '2026-12-10', moyenne: 82, nbJours: 2 });
    });

    test('taux de ponte : rien sans œufs ou sans effectif', () => {
        expect(tauxDePonte([{ date_releve: '2026-12-10', oeufs_collectes: null }], 500)).toBeNull();
        expect(tauxDePonte([{ date_releve: '2026-12-10', oeufs_collectes: 10 }], 0)).toBeNull();
    });

    test('semaine d’élevage', () => {
        expect(semaineDepuisDemarrage('2026-12-01', '2026-12-01')).toBe(1);
        expect(semaineDepuisDemarrage('2026-12-01', '2026-12-08')).toBe(2);
        expect(semaineDepuisDemarrage('2026-12-10', '2026-12-01')).toBeNull();
    });

    test('œufs et indice de consommation selon la spéculation (non précisée : comportement historique)', () => {
        expect([null, 'PONTE', 'REPRO_CHAIR', 'CHAIR', 'POULETTE'].map(saisitDesOeufs)).toEqual([true, true, true, false, false]);
        expect([null, 'CHAIR', 'POULETTE', 'PONTE', 'REPRO_PONTE'].map(suitLeFcr)).toEqual([true, true, true, false, false]);
    });
});
