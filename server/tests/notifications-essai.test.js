const request = require('supertest');
const { createTestPool, buildApp, seedRolesEtSecteurs } = require('./helpers/testApp');

// Jamais de vrai appel à l'API Meta : on intercepte l'envoi du code (voir essai-autonome.test.js).
jest.mock('../src/whatsapp', () => ({
    envoyerMessageWhatsapp: jest.fn().mockResolvedValue({}),
    estConfigure: jest.fn(() => true),
}));

const TEL = '+221771112233';
const { notifierNouvelEssai, creerRegroupeur, envoyerPush, lignePush } = require('../src/notificationsEssai');

describe('regroupement des notifications en cas de pic', () => {
    function creer(options = {}) {
        let t = 1_000_000;
        const planifies = [];
        const recaps = [];
        const regroupeur = creerRegroupeur({
            maxImmediat: 3,
            fenetreMs: 600_000,
            maintenant: () => t,
            planifier: (fn, delai) => {
                planifies.push({ fn, delai });
                return {};
            },
            envoyerRecap: (n) => recaps.push(n),
            ...options,
        });
        return { regroupeur, planifies, recaps, avancer: (ms) => { t += ms; } };
    }

    test("les premières notifications partent tout de suite, les suivantes sont regroupées", () => {
        const { regroupeur } = creer();
        expect([1, 2, 3, 4, 5].map(() => regroupeur.enregistrer())).toEqual(['immediat', 'immediat', 'immediat', 'regroupe', 'regroupe']);
    });

    test("un seul récapitulatif est planifié, à la fin de la fenêtre, avec le bon nombre", () => {
        const { regroupeur, planifies, recaps, avancer } = creer();
        for (let i = 0; i < 3; i++) regroupeur.enregistrer();
        avancer(60_000);
        regroupeur.enregistrer();
        regroupeur.enregistrer();
        regroupeur.enregistrer();

        expect(planifies).toHaveLength(1);
        expect(planifies[0].delai).toBe(600_000 - 60_000);
        planifies[0].fn();
        expect(recaps).toEqual([3]);
    });

    test("après la fenêtre, le compteur repart et les notifications redeviennent immédiates", () => {
        const { regroupeur, avancer } = creer();
        for (let i = 0; i < 4; i++) regroupeur.enregistrer();
        avancer(600_001);
        expect(regroupeur.enregistrer()).toBe('immediat');
    });

    test("un récapitulatif envoyé remet l'attente à zéro : le suivant peut en planifier un autre", () => {
        const { regroupeur, planifies, recaps, avancer } = creer();
        for (let i = 0; i < 4; i++) regroupeur.enregistrer();
        planifies[0].fn();
        avancer(600_001);
        for (let i = 0; i < 4; i++) regroupeur.enregistrer();
        expect(planifies).toHaveLength(2);
        planifies[1].fn();
        expect(recaps).toEqual([1, 1]);
    });
});

describe('notifierNouvelEssai', () => {
    const infos = { nomFerme: 'Deuce', telephone: TEL, secteurs: ['Aviculture'], source: 'essai', codePartenaire: 'ABC' };
    const toujoursImmediat = { enregistrer: () => 'immediat' };

    test("envoie un push SANS le numéro de téléphone, et un e-mail détaillé", async () => {
        const push = jest.fn().mockResolvedValue(true);
        const envoyerEmail = jest.fn().mockResolvedValue({});
        const res = await notifierNouvelEssai(infos, { push, envoyerEmail, emailConfigure: () => true, regroupeur: toujoursImmediat });

        expect(res).toBe('envoye');
        expect(push).toHaveBeenCalledTimes(1);
        const { titre, message } = push.mock.calls[0][0];
        expect(titre).toBe('Nouvel essai ouvert');
        expect(message).toContain('Deuce');
        expect(message).toContain('Aviculture');
        expect(message).toContain('ABC');
        expect(message).not.toContain('771112233'); // le numéro n'est jamais publié sur ntfy.sh
        expect(envoyerEmail).toHaveBeenCalledWith(infos); // l'e-mail, lui, porte le numéro
    });

    test("pas d'e-mail quand l'envoi d'e-mails n'est pas configuré (dev, tests)", async () => {
        const envoyerEmail = jest.fn();
        await notifierNouvelEssai(infos, { push: jest.fn().mockResolvedValue(false), envoyerEmail, emailConfigure: () => false, regroupeur: toujoursImmediat });
        expect(envoyerEmail).not.toHaveBeenCalled();
    });

    test("une panne du push n'empêche pas l'e-mail, et la fonction ne rejette jamais", async () => {
        const erreur = jest.spyOn(console, 'error').mockImplementation(() => {});
        const envoyerEmail = jest.fn().mockResolvedValue({});
        const res = await notifierNouvelEssai(infos, {
            push: jest.fn().mockRejectedValue(new Error('ntfy injoignable')),
            envoyerEmail,
            emailConfigure: () => true,
            regroupeur: toujoursImmediat,
        });
        expect(res).toBe('envoye');
        expect(envoyerEmail).toHaveBeenCalledTimes(1);
        expect(erreur).toHaveBeenCalled();
        erreur.mockRestore();
    });

    test("une panne de l'e-mail n'empêche pas le push", async () => {
        const erreur = jest.spyOn(console, 'error').mockImplementation(() => {});
        const push = jest.fn().mockResolvedValue(true);
        const res = await notifierNouvelEssai(infos, {
            push,
            envoyerEmail: jest.fn().mockRejectedValue(new Error('Resend en panne')),
            emailConfigure: () => true,
            regroupeur: toujoursImmediat,
        });
        expect(res).toBe('envoye');
        expect(push).toHaveBeenCalledTimes(1);
        erreur.mockRestore();
    });

    test("pendant un pic, rien n'est envoyé individuellement", async () => {
        const push = jest.fn();
        const envoyerEmail = jest.fn();
        const res = await notifierNouvelEssai(infos, { push, envoyerEmail, emailConfigure: () => true, regroupeur: { enregistrer: () => 'regroupe' } });
        expect(res).toBe('regroupe');
        expect(push).not.toHaveBeenCalled();
        expect(envoyerEmail).not.toHaveBeenCalled();
    });
});

describe('push ntfy', () => {
    test("sans sujet configuré : aucun appel réseau", async () => {
        const fetchFn = jest.fn();
        expect(await envoyerPush({ titre: 'T', message: 'M' }, { fetchFn, topic: '' })).toBe(false);
        expect(fetchFn).not.toHaveBeenCalled();
    });

    test("publie en JSON (les accents ne passent pas dans les en-têtes HTTP) avec le sujet dans le corps", async () => {
        const fetchFn = jest.fn().mockResolvedValue({ ok: true });
        await envoyerPush({ titre: 'Nouvel essai ouvert', message: 'Ferme — Élevage', tags: ['seedling'] }, { fetchFn, topic: 'secret-topic' });
        const [url, options] = fetchFn.mock.calls[0];
        expect(url).toBe('https://ntfy.sh');
        expect(options.headers).toEqual({ 'Content-Type': 'application/json' });
        expect(JSON.parse(options.body)).toEqual({ topic: 'secret-topic', title: 'Nouvel essai ouvert', message: 'Ferme — Élevage', tags: ['seedling'] });
    });

    test("une réponse d'erreur de ntfy est signalée", async () => {
        const fetchFn = jest.fn().mockResolvedValue({ ok: false, status: 500 });
        await expect(envoyerPush({ titre: 'T', message: 'M' }, { fetchFn, topic: 'x' })).rejects.toThrow('500');
    });
});

describe('ligne du push', () => {
    test("nom, secteur, code partenaire et origine — jamais de numéro", () => {
        expect(lignePush({ nomFerme: 'Deuce', secteurs: ['Aviculture'], source: 'demo', codePartenaire: 'ABC' })).toBe('Deuce — Aviculture — code ABC — via demande de démo');
        expect(lignePush({ nomFerme: 'Deuce' })).toBe('Deuce');
    });
});

describe("branchement dans le parcours d'essai (POST /api/essai/verifier)", () => {
    let pool;
    let app;
    let notifier;
    const ancienEnv = { ...process.env };

    beforeEach(async () => {
        jest.resetModules();
        jest.doMock('../src/notificationsEssai', () => ({ notifierNouvelEssai: jest.fn().mockResolvedValue('envoye') }));
        notifier = require('../src/notificationsEssai').notifierNouvelEssai;
        process.env.ESSAI_AUTONOME_ACTIF = 'true';
        process.env.WHATSAPP_TEMPLATE_AUTH_NOM = 'code_connexion_massla';
        const { createTestPool: ctp, buildApp: ba, seedRolesEtSecteurs: seed } = require('./helpers/testApp');
        pool = ctp();
        await seed(pool);
        app = ba(pool, ['essai', 'production']);
    });

    afterEach(async () => {
        jest.dontMock('../src/notificationsEssai');
        process.env = { ...ancienEnv };
        await pool.end();
    });

    function dernierCode() {
        const { envoyerMessageWhatsapp } = require('../src/whatsapp');
        const appels = envoyerMessageWhatsapp.mock.calls;
        return appels[appels.length - 1][1].composants[0].parameters[0].text;
    }

    async function inscrire(corps = {}) {
        const res = await request(app).post('/api/essai/inscription').send({ nomFerme: 'Ferme du Test', telephone: TEL, ...corps });
        expect(res.status).toBe(202);
    }

    test("créer le compte ne notifie pas : seule la confirmation du numéro le fait", async () => {
        await inscrire();
        expect(notifier).not.toHaveBeenCalled();
    });

    test("la première confirmation notifie une fois, avec le nom de la ferme, le numéro et l'origine", async () => {
        await inscrire({ source: 'demo' });
        const res = await request(app).post('/api/essai/verifier').send({ telephone: TEL, code: dernierCode() });
        expect(res.status).toBe(200);

        expect(notifier).toHaveBeenCalledTimes(1);
        const infos = notifier.mock.calls[0][0];
        expect(infos.nomFerme).toBe('Ferme du Test');
        expect(infos.telephone).toBe(TEL);
        expect(infos.source).toBe('demo');
        expect(Array.isArray(infos.secteurs)).toBe(true);
    });

    test("les connexions suivantes de la même ferme ne notifient plus", async () => {
        await inscrire();
        await request(app).post('/api/essai/verifier').send({ telephone: TEL, code: dernierCode() });
        expect(notifier).toHaveBeenCalledTimes(1);

        await pool.query(`UPDATE utilisateurs SET login_code_envoye_le = now() - interval '2 minutes'`);
        const code = await request(app).post('/api/essai/code').send({ telephone: TEL });
        expect(code.status).toBe(202);
        const res = await request(app).post('/api/essai/verifier').send({ telephone: TEL, code: dernierCode() });
        expect(res.status).toBe(200);

        expect(notifier).toHaveBeenCalledTimes(1);
    });

    test("un code faux ne notifie pas", async () => {
        await inscrire();
        const faux = dernierCode() === '000000' ? '111111' : '000000';
        const res = await request(app).post('/api/essai/verifier').send({ telephone: TEL, code: faux });
        expect(res.status).toBe(401);
        expect(notifier).not.toHaveBeenCalled();
    });
});
