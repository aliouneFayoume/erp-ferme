-- ==============================================================================
-- ERP FERME INTÉGRÉE "MASSLA" - SCHEMA DE BASE DE DONNÉES (PostgreSQL)
-- Base fournie par le client, étendue pour couvrir le cahier des charges :
--   - Soft delete (deleted_at) + journal d'audit
--   - Double pool de stock B2B / B2C
--   - Relevés production étendus (pH, température, biométrie, récolte)
--   - Caisse chauffeur virtuelle
--   - Abonnements B2C (paniers récurrents)
-- ==============================================================================

-- Registre des migrations SQL appliquées (audit systèmes/développement 2026-08-11) — voir
-- migration-15-registre-migrations.sql pour le contexte complet et le modèle à suivre pour toute
-- nouvelle migration. Présente ici pour que toute base créée à partir de ce schéma (fraîche, tests)
-- l'ait dès le départ, sans dépendre de l'exécution manuelle de la migration 15.
CREATE TABLE schema_migrations (
    nom TEXT PRIMARY KEY,
    appliquee_le TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- --------------------------------------------------------
-- 0. ORGANISATIONS (PROTOTYPE MULTI-TENANT)
-- --------------------------------------------------------
-- Prototype d'isolement multi-organisations (cf. plan multi-tenant) : chaque organisation est une
-- ferme cliente distincte. roles/permissions restent globaux (pas propres à une organisation) ;
-- tout le reste des données métier (utilisateurs, clients, secteurs, produits, commandes, lots,
-- caisses chauffeur) est rattaché à une organisation via tenant_id.

-- Partenaires d'affiliation (migration-46) : déclarés AVANT organisations, qui les référence. Réservés au superviseur
-- plateforme (rls-policies.sql). Le code est toujours en MAJUSCULES ([A-Z0-9_-]), vérifié par le serveur.
CREATE TABLE partenaires (
    id SERIAL PRIMARY KEY,
    code VARCHAR(40) NOT NULL UNIQUE,
    nom VARCHAR(100) NOT NULL,
    commission_pct INT NOT NULL DEFAULT 20 CHECK (commission_pct >= 0 AND commission_pct <= 100),
    commission_mois INT NOT NULL DEFAULT 12 CHECK (commission_mois >= 0), -- durée de la commission, en mois après la création de chaque ferme
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    notes TEXT,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Sommes réellement versées à un partenaire : sert à calculer le « reste dû » (routes/plateforme.js).
CREATE TABLE versements_partenaires (
    id SERIAL PRIMARY KEY,
    partenaire_id INT NOT NULL REFERENCES partenaires(id),
    montant_fcfa INT NOT NULL CHECK (montant_fcfa > 0),
    date_versement DATE NOT NULL DEFAULT CURRENT_DATE,
    note TEXT,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE organisations (
    id SERIAL PRIMARY KEY,
    nom VARCHAR(100) NOT NULL,
    -- Affiliation (migration-46) : partenaire qui a recommandé la ferme, et le code tel que la personne l'a saisi (audit).
    -- Sans effet pour la ferme (aucun avantage) ; ne sert qu'à calculer la commission du partenaire sur les paiements réels.
    partenaire_id INT REFERENCES partenaires(id),
    code_partenaire_saisi VARCHAR(40),
    -- Sous-domaine (<slug>.massla.sn) utilisé UNIQUEMENT pour l'image de marque avant connexion
    -- (routes/public.js) : la ferme racine massla.sn continue de servir Massla par défaut, sans
    -- changer la logique de connexion elle-même (email reste global, voir utilisateurs.email).
    -- Nullable : les fixtures de test (verify-rls.js) n'en ont pas besoin ; toute vraie ferme créée
    -- via creerFerme.js en reçoit toujours un.
    slug VARCHAR(63) UNIQUE,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    -- Soft delete : une ferme qui n'est plus cliente disparaît de la vue plateforme (voir
    -- routes/plateforme.js) et son accès est bloqué (requireAuth, auth.js), mais ses données
    -- restent intactes — jamais de suppression physique, même logique qu'ailleurs dans ce schéma.
    deleted_at TIMESTAMP,
    -- Identifie l'organisation de la plateforme elle-même (Ferme Massla) — jamais une seconde
    -- organisation. Sert à décider quels identifiants WhatsApp utiliser pour les relances de
    -- facturation client (routes/finance.js) : Massla utilise les identifiants globaux
    -- (WHATSAPP_ACCESS_TOKEN, server/.env), toute autre ferme doit configurer les siens
    -- (organisation_whatsapp_config, réglages self-service) — voir la demande explicite de
    -- l'utilisateur de ne pas partager le numéro WhatsApp de Massla avec les autres clients.
    est_plateforme BOOLEAN NOT NULL DEFAULT FALSE,
    -- Dépôt GPS (optimisation de tournée, routing.js) et en-tête de facture PDF (facturePdf.js) —
    -- audit systèmes 2026-08-11 (item #13). Nullables : une ferme sans coordonnées renseignées se
    -- replie sur le dépôt par défaut de routing.js (routes/logistique.js) plutôt que d'échouer ;
    -- une facture sans adresse/téléphone omet simplement ces lignes plutôt que d'afficher "null".
    gps_lat NUMERIC,
    gps_lng NUMERIC,
    adresse VARCHAR(255),
    telephone VARCHAR(20),
    -- Relance WhatsApp automatique des factures clients impayées 7 jours après l'échéance
    -- (relancesAuto.js). Activée par défaut ; l'admin de la ferme peut la couper (réglages).
    relances_auto_actives BOOLEAN NOT NULL DEFAULT TRUE
);

-- --------------------------------------------------------
-- 1. UTILISATEURS & SÉCURITÉ (RBAC)
-- --------------------------------------------------------

CREATE TABLE roles (
    id SERIAL PRIMARY KEY,
    nom VARCHAR(50) UNIQUE NOT NULL -- 'admin', 'comptable', 'chef_prod', 'livreur'
);

CREATE TABLE utilisateurs (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    nom_complet VARCHAR(100) NOT NULL,
    email VARCHAR(100) UNIQUE, -- global ; facultatif depuis migration-35 (un compte d'essai s'identifie par son téléphone) — voir la contrainte utilisateurs_identifiant_chk plus bas
    mot_de_passe_hash VARCHAR(255) NOT NULL,
    role_id INT REFERENCES roles(id),
    secteur_id INT, -- pour un chef de prod : secteur unique auquel il a accès
    actif BOOLEAN DEFAULT TRUE,
    -- Vue plateforme (routes/plateforme.js) : accès en lecture à toutes les organisations, réservé
    -- à Alioune (support/vente multi-fermes) — sans rapport avec le rôle 'admin', qui reste
    -- scopé à sa propre organisation comme pour tout le monde. Activé manuellement en base pour un
    -- seul compte, jamais via l'inscription self-service ni l'API.
    est_superviseur_plateforme BOOLEAN NOT NULL DEFAULT FALSE,
    -- Révocation de session (auth.js:requireAuth) : incrémenté à chaque changement de mot de passe,
    -- désactivation, suppression, ou changement de rôle/secteur. Un JWT embarque cette valeur au
    -- moment de sa signature (signToken) ; si elle ne correspond plus à celle en base, le token est
    -- rejeté même s'il n'a pas encore expiré (jusqu'à 12h sinon) — audit sécurité 2026-08-11 (E2).
    token_version INT NOT NULL DEFAULT 1,
    -- Durcissement sécurité (migration-20) : vérification d'email + MFA. DEFAULT FALSE ici (schéma
    -- d'une base FRAÎCHE, jamais de ligne pré-existante à préserver) — le grandfathering DEFAULT
    -- TRUE→FALSE ne s'applique qu'à la migration elle-même sur une base déjà en production.
    email_verifie BOOLEAN NOT NULL DEFAULT FALSE,
    email_verification_token_hash VARCHAR(64),
    email_verification_expire_le TIMESTAMP,
    -- Réinitialisation de mot de passe en libre-service (migration-31) : SHA-256 du jeton + échéance (1 h).
    reset_token_hash VARCHAR(64),
    reset_expire_le TIMESTAMP,
    mfa_actif BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_methode VARCHAR(10) CHECK (mfa_methode IS NULL OR mfa_methode IN ('TOTP', 'WHATSAPP')),
    -- Chiffré au repos via credentials.js (chiffrer/dechiffrer), même AES-256-GCM que les
    -- identifiants PayDunya/WhatsApp par tenant — jamais de secret TOTP en clair.
    mfa_totp_secret_chiffre TEXT,
    mfa_whatsapp_numero VARCHAR(20),
    -- Posé explicitement à TRUE par l'application (creerFerme.js, routes/utilisateurs.js) à la
    -- création d'un compte admin — jamais un défaut global par rôle.
    mfa_obligatoire BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_code_hash VARCHAR(64),
    mfa_code_expire_le TIMESTAMP,
    mfa_code_tentatives INT NOT NULL DEFAULT 0,
    -- Essai autonome (migration-35) : connexion par code WhatsApp à 6 chiffres, sans e-mail ni mot de passe.
    -- Colonnes distinctes de mfa_code_* : ce n'est pas un second facteur mais le seul facteur de ces comptes.
    telephone VARCHAR(20) UNIQUE, -- numéro WhatsApp au format E.164 (normaliserTelephone), unique à l'échelle de la plateforme
    telephone_verifie BOOLEAN NOT NULL DEFAULT FALSE,
    login_code_hash VARCHAR(64),
    login_code_expire_le TIMESTAMP,
    login_code_tentatives INT NOT NULL DEFAULT 0,
    login_code_envoye_le TIMESTAMP,
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT utilisateurs_identifiant_chk CHECK (email IS NOT NULL OR telephone IS NOT NULL)
);

-- Chaque organisation est son propre agrégateur de paiement PayDunya (ses propres identifiants,
-- son propre compte marchand) — Massla n'est qu'une organisation comme une autre de ce point de
-- vue, avec ses identifiants migrés depuis les variables d'environnement historiques. Une ligne
-- par organisation ; absente tant que l'admin de cette organisation n'a pas renseigné ses clés
-- (voir routes/parametres-paiement.js). Les 4 identifiants sont chiffrés au repos (credentials.js) :
-- jamais lisibles en clair dans un dump ou un accès direct à la base.
CREATE TABLE organisation_paydunya_config (
    tenant_id INT PRIMARY KEY REFERENCES organisations(id),
    mode VARCHAR(10) CHECK (mode IN ('test', 'live')) NOT NULL DEFAULT 'test',
    master_key_chiffre TEXT NOT NULL,
    private_key_chiffre TEXT NOT NULL,
    public_key_chiffre TEXT NOT NULL,
    token_chiffre TEXT NOT NULL,
    mis_a_jour_par INT REFERENCES utilisateurs(id),
    mis_a_jour_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Identifiants WhatsApp Business Cloud API propres à une organisation (server/src/whatsapp.js),
-- même logique que organisation_paydunya_config ci-dessus : chaque ferme (hors Massla elle-même,
-- voir organisations.est_plateforme) doit utiliser son propre compte WhatsApp Business pour
-- relancer SES clients, pas celui de Massla — configuré en self-service, voir
-- routes/parametres-whatsapp.js.
CREATE TABLE organisation_whatsapp_config (
    tenant_id INT PRIMARY KEY REFERENCES organisations(id),
    access_token_chiffre TEXT NOT NULL,
    phone_number_id_chiffre TEXT NOT NULL,
    template_nom VARCHAR(100) NOT NULL DEFAULT 'hello_world',
    template_langue VARCHAR(10) NOT NULL DEFAULT 'en_US',
    mis_a_jour_par INT REFERENCES utilisateurs(id),
    mis_a_jour_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 2. CRM & CLIENTS (B2B / B2C)
-- --------------------------------------------------------

CREATE TABLE clients (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    nom VARCHAR(100) NOT NULL,
    type_client VARCHAR(10) CHECK (type_client IN ('B2B', 'B2C')),
    categorie_tarifaire VARCHAR(20) DEFAULT 'standard', -- 'standard', 'grossiste', 'restaurant'
    telephone VARCHAR(20) UNIQUE NOT NULL,
    adresse TEXT,
    gps_lat NUMERIC, -- Pour la carte du livreur
    gps_lng NUMERIC, -- Pour la carte du livreur
    limite_credit NUMERIC DEFAULT 0.00, -- Limite d'encours pour B2B
    solde_encours NUMERIC DEFAULT 0.00, -- Dette actuelle (pour le Dashboard)
    est_abonne BOOLEAN DEFAULT FALSE, -- Pour les paniers B2C récurrents
    pin_hash VARCHAR(255), -- Code d'accès au portail client (haché comme un mot de passe), NULL tant qu'aucun n'a été généré
    pin_version INT NOT NULL DEFAULT 1, -- Incrémenté à chaque régénération du PIN : invalide immédiatement les sessions portail déjà émises
    pin_tentatives_echouees INT NOT NULL DEFAULT 0, -- Verrouillage par compte (routes/portail.js) : un PIN à 6 chiffres a peu d'entropie, la limite par IP seule (express-rate-limit) est contournable en distribuant les tentatives sur plusieurs IP
    pin_bloque_jusqu TIMESTAMPTZ, -- Non NULL et dans le futur => connexion refusée même avec le bon PIN, jusqu'à expiration
    est_demo BOOLEAN NOT NULL DEFAULT FALSE, -- client de la « Ferme démo » d'un essai (migration-36) : supprimé avec la démo
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE abonnements (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    client_id INT REFERENCES clients(id),
    produit_id INT, -- FK ajoutée après création de produits
    quantite INT NOT NULL DEFAULT 1 CHECK (quantite > 0),
    frequence VARCHAR(20) CHECK (frequence IN ('HEBDOMADAIRE', 'BIMENSUEL', 'MENSUEL')) DEFAULT 'HEBDOMADAIRE',
    jour_livraison VARCHAR(10), -- 'LUNDI', 'MARDI', ...
    actif BOOLEAN DEFAULT TRUE,
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 3. PRODUCTION & PWA (Offline-First)
-- --------------------------------------------------------

CREATE TABLE secteurs (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    nom VARCHAR(50) NOT NULL, -- libre par organisation (prototype) : plus limité à 'Avicole'/'Piscicole'/'Maraîcher'
    suivi_recolte BOOLEAN DEFAULT FALSE, -- coché pour un secteur de type culture (maturité/récolte à suivre), ex-"Maraîcher"
    parent_secteur_id INT REFERENCES secteurs(id), -- ex: "Bovins" a pour parent "Élevage" — profondeur max 1 niveau, validée côté route, pas en SQL
    suivi_individuel BOOLEAN NOT NULL DEFAULT FALSE -- coché pour un secteur suivi animal par animal (voir 3bis), pas par lot/effectif global
);

CREATE TABLE lots_production (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id),
    -- UNIQUE (tenant_id, code_lot) et non UNIQUE global (audit sécurité 2026-08-11, M3) : une
    -- contrainte globale empêchait DÉFINITIVEMENT deux fermes différentes d'utiliser le même code
    -- de lot (ex: 'A-45'), sans aucune raison métier de l'interdire entre fermes distinctes.
    code_lot VARCHAR(50) NOT NULL, -- ex: 'A-45'
    quantite_initiale INT NOT NULL,
    date_demarrage DATE NOT NULL,
    statut VARCHAR(20) CHECK (statut IN ('EN_COURS', 'ABATTAGE', 'TERMINE', 'PERDU')),
    culture VARCHAR(100), -- Maraîcher : type de culture (tomate, chou, ...) — planification des cultures
    duree_maturite_jours INT, -- Maraîcher : durée avant récolte prévue, en jours depuis date_demarrage
    espece VARCHAR(100), -- Piscicole : espèce actuellement dans ce bassin (voir migration-28) ; change quand des poissons y sont déplacés
    est_demo BOOLEAN NOT NULL DEFAULT FALSE, -- lot de la « Ferme démo » d'un essai (migration-35) : créé TERMINÉ, supprimable en un clic
    prix_aliment_kg NUMERIC, -- prix moyen du kg d'aliment de ce lot, saisi une fois : sert au bilan par lot (migration-36)
    site VARCHAR(100), -- Ostréiculture : zone, bolong ou lagune (migration-41)
    type_structure VARCHAR(20), -- Ostréiculture : GUIRLANDE, POCHE, TABLE, LIGNE, COLLECTEUR, AUTRE
    origine_lot VARCHAR(20), -- Ostréiculture : CAPTAGE, ACHAT, CUEILLETTE
    speculation VARCHAR(20) CHECK (speculation IS NULL OR speculation IN ('CHAIR', 'POULETTE', 'PONTE', 'REPRO_CHAIR', 'REPRO_PONTE')), -- Avicole (migration-47) ; NULL = non précisée
    age_arrivee_semaines INT CHECK (age_arrivee_semaines IS NULL OR (age_arrivee_semaines >= 0 AND age_arrivee_semaines <= 150)), -- Avicole (migration-47) : âge des oiseaux à l'arrivée
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    UNIQUE (tenant_id, code_lot)
);

-- Déplacements de poissons entre bassins (voir migration-29) : historique des mouvements.
CREATE TABLE mouvements_bassins (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    lot_source_id INT NOT NULL REFERENCES lots_production(id),
    lot_destination_id INT NOT NULL REFERENCES lots_production(id),
    quantite INT NOT NULL CHECK (quantite > 0),
    espece VARCHAR(100),
    date_mouvement DATE NOT NULL,
    effectif_source_apres INT NOT NULL,
    effectif_destination_apres INT NOT NULL,
    notes TEXT,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE releves_journaliers (
    id SERIAL PRIMARY KEY,
    lot_id INT REFERENCES lots_production(id),
    utilisateur_id INT REFERENCES utilisateurs(id),
    date_releve DATE NOT NULL,
    mortalite INT DEFAULT 0,
    conso_aliment_kg NUMERIC DEFAULT 0.00,
    poids_moyen_g NUMERIC DEFAULT 0.00, -- biométrie (poids moyen échantillonné)
    taille_moyenne_cm NUMERIC, -- Piscicole : biométrie (taille moyenne échantillonnée)
    temperature_eau NUMERIC, -- Piscicole : qualité de l'eau
    ph_eau NUMERIC, -- Piscicole : qualité de l'eau
    intrants_utilises TEXT, -- Maraîcher : semences/engrais/phytosanitaires
    quantite_recoltee_kg NUMERIC, -- Maraîcher : récolte du jour
    oeufs_collectes INT, -- Avicole : ramassage du jour (converti en plateaux, voir secteurs.produit_oeufs_id)
    notes TEXT,
    est_synchronise BOOLEAN DEFAULT TRUE, -- Essentiel pour la PWA (gestion offline)
    client_id VARCHAR(64), -- identifiant unique créé par le navigateur : un envoi rejoué n'est jamais compté deux fois (migration-30)
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX uq_releves_lot_client ON releves_journaliers (lot_id, client_id);

-- Ostréiculture (migration-41) : mesures propres aux huîtres, saisies dans les relevés d'une structure suivie.
ALTER TABLE releves_journaliers ADD COLUMN salinite_ppt NUMERIC; -- salinité de l'eau, en ‰
ALTER TABLE releves_journaliers ADD COLUMN naissain_capte INT; -- naissain capté (structures de captage)
ALTER TABLE releves_journaliers ADD COLUMN nb_mesures INT; -- nombre d'huîtres mesurées pour la taille moyenne (échantillon)
ALTER TABLE releves_journaliers ADD COLUMN entretien VARCHAR(60); -- NETTOYAGE, DEDOUBLAGE, HAUTEUR (séparés par des virgules)

-- Autres coûts d'un lot (migration-36) : poussins, vaccins/vétérinaire, main-d'œuvre, transport, autre. L'aliment n'y est pas :
-- il se calcule depuis les relevés (kg consommés) × lots_production.prix_aliment_kg. Sert au bilan par lot (routes/production.js).
CREATE TABLE couts_lot (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    lot_id INT NOT NULL REFERENCES lots_production(id),
    categorie VARCHAR(30) NOT NULL CHECK (categorie IN ('Poussins', 'Vétérinaire', 'Main d''œuvre', 'Transport', 'Autre')),
    libelle VARCHAR(150),
    montant NUMERIC NOT NULL CHECK (montant >= 0),
    date_cout DATE NOT NULL DEFAULT CURRENT_DATE,
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_couts_lot_lot ON couts_lot (lot_id);

-- Récoltes d'une structure ostréicole (migration-41) : vente fraîche à la douzaine, calibres facultatifs, destination.
CREATE TABLE recoltes_ostreicoles (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    lot_id INT NOT NULL REFERENCES lots_production(id),
    date_recolte DATE NOT NULL DEFAULT CURRENT_DATE,
    douzaines NUMERIC NOT NULL CHECK (douzaines >= 0),
    nombre INT NOT NULL CHECK (nombre >= 0),
    kg NUMERIC,
    calibre_0 INT,
    calibre_1 INT,
    calibre_2 INT,
    calibre_3 INT,
    destination VARCHAR(20) NOT NULL DEFAULT 'FRAIS' CHECK (destination IN ('FRAIS', 'TRANSFORMATION', 'FAMILLE')),
    notes TEXT,
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX idx_recoltes_ostreicoles_lot ON recoltes_ostreicoles (lot_id);

-- --------------------------------------------------------
-- 3bis. ÉLEVAGE INDIVIDUEL (bovins/ovins/caprins) — suivi animal par animal, pas par lot
-- --------------------------------------------------------
-- Un secteur `suivi_individuel = TRUE` (Bovins/Ovins/Caprins) porte des `animaux` au lieu de
-- `lots_production` — un ruminant a une valeur individuelle, une longue durée de vie, et une
-- identité qu'on veut suivre (poids, santé, reproduction), contrairement à un lot de volailles.
-- `reproductions` est déclarée avant `animaux` à cause de la FK `animaux.reproduction_id`.

CREATE TABLE reproductions (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    mere_id INT, -- FK vers animaux ajoutée après la création de la table animaux (dépendance circulaire)
    pere_id INT, -- optionnel ; FK ajoutée de même
    date_saillie DATE NOT NULL,
    date_mise_bas_prevue DATE, -- estimée côté client à la saisie (gestation par espèce), figée ici
    date_mise_bas_reelle DATE,
    nombre_petits INT,
    statut VARCHAR(15) CHECK (statut IN ('EN_COURS', 'MISE_BAS', 'ECHEC')) NOT NULL DEFAULT 'EN_COURS',
    notes TEXT,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE animaux (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id), -- toujours un secteur ENFANT (Bovins/Ovins/Caprins), jamais le parent "Élevage"
    identifiant VARCHAR(30) NOT NULL, -- boucle/tag, ex 'BOV-0042'
    espece VARCHAR(10) CHECK (espece IN ('BOVIN', 'OVIN', 'CAPRIN')) NOT NULL,
    race VARCHAR(50),
    sexe VARCHAR(1) CHECK (sexe IN ('M', 'F')) NOT NULL,
    date_naissance DATE,
    mere_id INT REFERENCES animaux(id), -- généalogie mère→petit uniquement (pas de pere_id sur l'animal lui-même)
    reproduction_id INT REFERENCES reproductions(id), -- regroupe les petits d'une même portée
    origine VARCHAR(10) CHECK (origine IN ('NE_FERME', 'ACHETE')) NOT NULL DEFAULT 'NE_FERME',
    statut VARCHAR(10) CHECK (statut IN ('VIVANT', 'VENDU', 'ABATTU', 'MORT')) NOT NULL DEFAULT 'VIVANT',
    date_sortie DATE, -- posée avec le statut à la sortie du troupeau (vente/abattage/mort)
    poids_initial_kg NUMERIC,
    est_demo BOOLEAN NOT NULL DEFAULT FALSE, -- animal du troupeau de démonstration d'un essai (migration-40) : supprimé avec la démo
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (tenant_id, identifiant) -- même convention que lots_production(tenant_id, code_lot) : pas d'unicité globale
);

CREATE INDEX idx_animaux_mere ON animaux(mere_id);
CREATE INDEX idx_animaux_secteur_statut ON animaux(secteur_id, statut);

ALTER TABLE reproductions ADD CONSTRAINT fk_reproductions_mere FOREIGN KEY (mere_id) REFERENCES animaux(id);
ALTER TABLE reproductions ADD CONSTRAINT fk_reproductions_pere FOREIGN KEY (pere_id) REFERENCES animaux(id);

-- Historique d'événements par animal (pesée/vaccination/traitement/observation) — table séparée de
-- `releves_journaliers` : celle-ci est câblée sur POST /production/sync (offline PWA par lot), y
-- mélanger le suivi par animal serait fragile. Les relevés d'animaux se saisissent hors ligne (file d'attente du
-- navigateur, voir web/js/views/elevage.js) : client_id, créé UNE fois par le navigateur, évite le doublon quand un envoi
-- est rejoué (migration-33).
CREATE TABLE releves_animal (
    id SERIAL PRIMARY KEY,
    animal_id INT REFERENCES animaux(id) ON DELETE CASCADE,
    utilisateur_id INT REFERENCES utilisateurs(id),
    date_releve DATE NOT NULL,
    type_evenement VARCHAR(20) CHECK (type_evenement IN ('PESEE', 'VACCINATION', 'TRAITEMENT', 'OBSERVATION')) NOT NULL,
    poids_kg NUMERIC, -- pertinent seulement pour PESEE
    produit_utilise VARCHAR(150), -- nom du vaccin/traitement
    notes TEXT,
    client_id VARCHAR(64),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX uq_releves_animal_client ON releves_animal (animal_id, client_id);

-- --------------------------------------------------------
-- 4. CATALOGUE & INVENTAIRE
-- --------------------------------------------------------

CREATE TABLE produits (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id),
    nom VARCHAR(100) NOT NULL,
    unite_mesure VARCHAR(20) CHECK (unite_mesure IN ('TETE', 'KG', 'CAISSE', 'BOTTES', 'DOUZAINE')), -- DOUZAINE : huître fraîche (migration-41)
    prix_unitaire_b2b NUMERIC NOT NULL, -- Tarif "restaurant" (B2B standard)
    prix_unitaire_b2c NUMERIC NOT NULL, -- Tarif "standard" (particuliers)
    prix_unitaire_grossiste NUMERIC, -- Tarif préférentiel gros volumes (catégorie B2B "grossiste") ; NULL = retombe sur le tarif B2B standard
    actif BOOLEAN DEFAULT TRUE,
    est_demo BOOLEAN NOT NULL DEFAULT FALSE, -- produit de la « Ferme démo » d'un essai (migration-36) : supprimé avec la démo
    deleted_at TIMESTAMP
);

ALTER TABLE abonnements ADD CONSTRAINT fk_abonnement_produit FOREIGN KEY (produit_id) REFERENCES produits(id);

CREATE TABLE stocks (
    id SERIAL PRIMARY KEY,
    produit_id INT REFERENCES produits(id) UNIQUE,
    quantite_disponible INT NOT NULL DEFAULT 0, -- pool total non réservé
    quantite_reservee_b2b INT NOT NULL DEFAULT 0, -- Double pool d'inventaire : réservé pros
    quantite_reservee_b2c INT NOT NULL DEFAULT 0, -- Double pool d'inventaire : réservé particuliers
    seuil_alerte INT DEFAULT 10,
    derniere_mise_a_jour TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 5. VENTES, COMMANDES & LOGISTIQUE
-- --------------------------------------------------------

CREATE TABLE commandes (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    -- UNIQUE (tenant_id, numero_commande) et non UNIQUE global (audit sécurité 2026-08-11, M3) :
    -- voir numero.js pour le générateur (corrigé le même jour — l'ancien produisait de vraies
    -- collisions en production, contrainte globale ou pas).
    numero_commande VARCHAR(20) NOT NULL, -- ex: 'CMD-8492'
    client_id INT REFERENCES clients(id),
    statut VARCHAR(20) CHECK (statut IN ('EN_ATTENTE', 'PREPAREE', 'EN_LIVRAISON', 'LIVREE', 'ANNULEE')),
    montant_total NUMERIC NOT NULL,
    est_demo BOOLEAN NOT NULL DEFAULT FALSE, -- vente de la « Ferme démo » d'un essai (migration-36) : supprimée avec la démo
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (tenant_id, numero_commande)
);

CREATE TABLE lignes_commande (
    id SERIAL PRIMARY KEY,
    commande_id INT REFERENCES commandes(id) ON DELETE CASCADE,
    produit_id INT REFERENCES produits(id),
    quantite INT NOT NULL CHECK (quantite > 0),
    prix_unitaire_applique NUMERIC NOT NULL, -- Fige le prix au moment de l'achat
    sous_total NUMERIC NOT NULL,
    lot_id INT REFERENCES lots_production(id) -- lot d'où viennent les sujets vendus sur cette ligne (facultatif) : base du bilan par lot (migration-36)
);

CREATE TABLE livraisons (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    commande_id INT REFERENCES commandes(id),
    livreur_id INT REFERENCES utilisateurs(id),
    date_prevue DATE NOT NULL,
    statut VARCHAR(20) CHECK (statut IN ('A_FAIRE', 'EN_COURS', 'TERMINEE', 'ECHOUEE')),
    notes_livreur TEXT,
    preuve_livraison TEXT, -- signature/photo (texte/URL en simulation)
    mise_a_jour_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 6. FINANCE & PAIEMENTS (API Mobile Money)
-- --------------------------------------------------------

CREATE TABLE factures (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    commande_id INT REFERENCES commandes(id),
    date_echeance DATE NOT NULL, -- Pour la gestion des encours à 30 jours (B2B)
    statut VARCHAR(20) CHECK (statut IN ('A_PAYER', 'PAYEE_PARTIEL', 'PAYEE', 'EN_RETARD')),
    montant_restant NUMERIC NOT NULL,
    -- Relance automatique (relancesAuto.js) : rappel_auto_envoye_le est posé AVANT l'envoi (claim
    -- atomique, jamais deux envois pour une même facture), remis à NULL si l'envoi échoue ;
    -- rappel_auto_tentatives plafonne les échecs répétés ; dernier_rappel_le = dernier rappel
    -- réussi, manuel ou automatique (évite de doubler une relance manuelle toute récente).
    rappel_auto_envoye_le TIMESTAMP,
    rappel_auto_tentatives INT NOT NULL DEFAULT 0,
    dernier_rappel_le TIMESTAMP
);

CREATE TABLE paiements (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    commande_id INT REFERENCES commandes(id),
    client_id INT REFERENCES clients(id),
    montant NUMERIC NOT NULL,
    methode_paiement VARCHAR(20) CHECK (methode_paiement IN ('WAVE', 'ORANGE_MONEY', 'ESPECES', 'VIREMENT')),
    reference_transaction VARCHAR(100), -- ID de transaction renvoyé par le Webhook de l'API
    -- Valeur envoyée à PayDunya à l'initiation (custom_data.reference_interne, voir paydunya.js) et
    -- renvoyée telle quelle dans l'IPN de confirmation : sert de vérification croisée du montant/
    -- référence à la réception de l'IPN (routes/finance.js), en plus du token lui-même — audit
    -- développement 2026-08-11 (liste "Ensuite"), jamais implémenté avant cette colonne.
    reference_interne VARCHAR(150),
    statut VARCHAR(20) CHECK (statut IN ('EN_ATTENTE', 'VALIDE', 'ECHOUE')),
    livreur_id INT REFERENCES utilisateurs(id), -- encaissement terrain (caisse chauffeur)
    date_paiement TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Caisse Chauffeur Virtuelle : ouverture/clôture journalière par livreur
CREATE TABLE caisses_chauffeur (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    livreur_id INT REFERENCES utilisateurs(id),
    date_caisse DATE NOT NULL,
    statut VARCHAR(20) CHECK (statut IN ('OUVERTE', 'CLOTUREE')) DEFAULT 'OUVERTE',
    montant_theorique NUMERIC DEFAULT 0.00, -- somme des encaissements applicatifs du jour
    montant_depose NUMERIC, -- déclaré par le comptable à la clôture
    ecart NUMERIC,
    valide_par INT REFERENCES utilisateurs(id),
    notes TEXT,
    ouverte_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    cloturee_le TIMESTAMP,
    UNIQUE (livreur_id, date_caisse)
);

-- --------------------------------------------------------
-- 7. COMPTABILITÉ ANALYTIQUE & RAPPROCHEMENT BANCAIRE
-- --------------------------------------------------------

-- Dépenses par pôle (aliment, intrants, main d'œuvre, ...) : permet de calculer la marge par secteur.
CREATE TABLE depenses (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id), -- NULL = dépense générale (non rattachée à un pôle)
    categorie VARCHAR(50) NOT NULL, -- 'Aliment', 'Intrants', 'Main d''œuvre', 'Vétérinaire', 'Logistique', 'Autre'
    montant NUMERIC NOT NULL,
    description TEXT,
    date_depense DATE NOT NULL,
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Relevés bancaires (saisie manuelle simulant un import) et rapprochement avec les paiements.
CREATE TABLE releves_bancaires (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    date_operation DATE NOT NULL,
    libelle TEXT NOT NULL,
    montant NUMERIC NOT NULL,
    type_operation VARCHAR(10) CHECK (type_operation IN ('CREDIT', 'DEBIT')) NOT NULL,
    paiement_id INT REFERENCES paiements(id), -- lien vers le paiement applicatif correspondant une fois rapproché
    rapproche BOOLEAN DEFAULT FALSE,
    rapproche_par INT REFERENCES utilisateurs(id),
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 7bis. APPROVISIONNEMENT (fournisseurs & commandes d'achat)
-- --------------------------------------------------------
-- Miroir côté achats du couple commandes/lignes_commande (côté ventes) pour le numéro/statut/soft
-- delete, mais porte sur des intrants achetés (aliment bétail, vaccins, semences, matériel...), pas
-- sur le catalogue `produits` (les produits VENDUS aux clients, avec tarifs B2B/B2C) : une commande
-- fournisseur ne doit donc pas référencer `produits` ni créditer `stocks`, d'où la désignation en
-- texte libre plutôt qu'une FK. Le seuil de réapprovisionnement réutilise stocks.seuil_alerte (déjà
-- utilisé pour le badge stock bas du Catalogue) comme simple signal pour l'équipe, sans lien
-- automatique avec les commandes fournisseurs.

CREATE TABLE fournisseurs (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    nom VARCHAR(150) NOT NULL,
    categorie VARCHAR(50), -- 'Aliment', 'Intrants', 'Vétérinaire', 'Matériel', 'Autre'
    telephone VARCHAR(30),
    email VARCHAR(150),
    adresse TEXT,
    notes TEXT,
    deleted_at TIMESTAMP,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE commandes_fournisseurs (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    -- UNIQUE (tenant_id, numero_commande) et non UNIQUE global (audit sécurité 2026-08-11, M3) —
    -- même raisonnement que commandes.numero_commande ci-dessus.
    numero_commande VARCHAR(20) NOT NULL, -- ex: 'CMF-8492'
    fournisseur_id INT REFERENCES fournisseurs(id),
    statut VARCHAR(20) CHECK (statut IN ('COMMANDEE', 'RECUE', 'ANNULEE')) DEFAULT 'COMMANDEE',
    date_commande DATE NOT NULL DEFAULT CURRENT_DATE,
    date_livraison_prevue DATE,
    date_livraison_reelle DATE, -- renseignée à la réception : base du suivi des délais fournisseur
    montant_total NUMERIC NOT NULL DEFAULT 0,
    notes TEXT,
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (tenant_id, numero_commande)
);

CREATE TABLE lignes_commande_fournisseur (
    id SERIAL PRIMARY KEY,
    commande_fournisseur_id INT REFERENCES commandes_fournisseurs(id) ON DELETE CASCADE,
    designation VARCHAR(150) NOT NULL, -- article acheté en texte libre (ex: "Aliment ponte 25kg"), pas un produit du catalogue de vente
    unite VARCHAR(30),
    quantite NUMERIC NOT NULL,
    prix_unitaire NUMERIC NOT NULL,
    sous_total NUMERIC NOT NULL
);

CREATE INDEX idx_commandes_fournisseurs_statut ON commandes_fournisseurs(statut);

-- --------------------------------------------------------
-- STOCK D'INTRANTS (aliment, engrais, phytosanitaires, vétérinaire...)
-- --------------------------------------------------------
-- Distinct du catalogue `produits`/`stocks` (destinés à la VENTE) : ici on suit ce que la ferme
-- CONSOMME pour produire — jusqu'ici uniquement suivi côté achat (lignes_commande_fournisseur, en
-- texte libre) et côté usage (releves_journaliers.conso_aliment_kg / intrants_utilises, jamais
-- déduit d'un quelconque stock). quantite_stock ici est la source de vérité, mise à jour UNIQUEMENT
-- via des mouvements (jamais modifiée directement), pour garder un historique auditable de chaque
-- entrée/sortie — même philosophie que `stocks` mais avec un vrai grand livre au lieu d'un seul
-- compteur.
CREATE TABLE intrants (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id), -- optionnel : intrant générique (ex: gasoil) si NULL
    nom VARCHAR(150) NOT NULL,
    -- IS NULL OR ... explicite (pas juste CHECK (categorie IN (...))) : categorie est optionnelle et
    -- pg-mem (tests) rejette à tort une ligne NULL sur un simple CHECK IN, contrairement à PostgreSQL
    -- où NULL passe silencieusement un CHECK — voir memory erp_ferme_pgmem_limitations.
    categorie VARCHAR(30) CHECK (categorie IS NULL OR categorie IN ('Aliment', 'Engrais', 'Phytosanitaire', 'Vétérinaire', 'Semences', 'Autre')),
    unite VARCHAR(30) NOT NULL, -- 'kg', 'L', 'sac', 'dose'...
    quantite_stock NUMERIC NOT NULL DEFAULT 0, -- peut devenir négatif (signal d'écart à investiguer), jamais bloqué de force
    seuil_alerte NUMERIC,
    deleted_at TIMESTAMP,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Grand livre des mouvements de stock — jamais modifié/supprimé après coup, seule façon de faire
-- varier intrants.quantite_stock (voir routes/intrants.js). motif distingue une entrée manuelle
-- d'une réception de commande fournisseur, et une sortie manuelle d'une déduction automatique
-- déclenchée par un relevé journalier (aliment consommé).
CREATE TABLE mouvements_intrants (
    id SERIAL PRIMARY KEY,
    intrant_id INT REFERENCES intrants(id) ON DELETE CASCADE,
    type VARCHAR(10) NOT NULL CHECK (type IN ('ENTREE', 'SORTIE')),
    quantite NUMERIC NOT NULL CHECK (quantite > 0), -- toujours positif ; `type` porte le sens
    motif VARCHAR(30) NOT NULL CHECK (motif IN ('MANUEL', 'RECEPTION_COMMANDE', 'RELEVE_JOURNALIER', 'AJUSTEMENT')),
    lot_id INT REFERENCES lots_production(id),
    commande_fournisseur_id INT REFERENCES commandes_fournisseurs(id),
    notes TEXT,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Intrant "aliment par défaut" d'un secteur (Avicole/Piscicole) : quand renseigné, chaque relevé
-- journalier avec un aliment consommé > 0 pour un lot de ce secteur déduit automatiquement cette
-- quantité de cet intrant (routes/production.js, POST /sync) — évite une double saisie manuelle.
ALTER TABLE secteurs ADD COLUMN intrant_alimentation_id INT REFERENCES intrants(id);

-- Lien optionnel d'une ligne d'achat vers le stock (ajouté ici, après `intrants`, plutôt que dans sa
-- définition ci-dessus, pour une raison purement d'ordre de création) : une ligne de matériel ou de
-- service n'a pas vocation à alimenter un stock, seule une ligne qui EST un intrant le fait.
ALTER TABLE lignes_commande_fournisseur ADD COLUMN intrant_id INT REFERENCES intrants(id);

-- Ramassage automatique (œufs Avicole, extensible à d'autres récoltes converties en unité de vente) :
-- quand renseigné, chaque relevé journalier avec oeufs_collectes > 0 pour un lot de ce secteur
-- alimente automatiquement le stock de ce produit du catalogue, converti en plateaux
-- (routes/production.js, POST /sync). oeufs_non_conditionnes reporte le reste (< 1 plateau) d'un
-- relevé à l'autre pour ne jamais perdre d'œufs à l'arrondi.
ALTER TABLE secteurs ADD COLUMN produit_oeufs_id INT REFERENCES produits(id);
ALTER TABLE secteurs ADD COLUMN oeufs_par_plateau INT NOT NULL DEFAULT 30 CHECK (oeufs_par_plateau > 0);
ALTER TABLE secteurs ADD COLUMN oeufs_non_conditionnes INT NOT NULL DEFAULT 0;

-- --------------------------------------------------------
-- 7ter. IMMOBILISATIONS (inventaire, entretien, amortissement — section de l'onglet Comptabilité)
-- --------------------------------------------------------

CREATE TABLE equipements (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id), -- NULL = matériel partagé entre secteurs (ex: véhicule de livraison)
    fournisseur_id INT REFERENCES fournisseurs(id), -- NULL = fournisseur non renseigné/inconnu
    nom VARCHAR(150) NOT NULL, -- ex: 'Motoculteur', 'Pompe à eau', 'Groupe électrogène'
    categorie VARCHAR(50), -- libre, ex: 'Motoculture', 'Irrigation', 'Transport', 'Autre'
    etat VARCHAR(20) CHECK (etat IN ('Bon', 'A réparer', 'Hors service')) DEFAULT 'Bon',
    quantite INT NOT NULL DEFAULT 1,
    date_achat DATE,
    valeur_achat NUMERIC,
    -- Amortissement linéaire optionnel : NULL = non amortissable (ex: petit outillage déjà passé en
    -- dépense directe à l'achat) — voir routes/immobilisations.js POST /amortissements/calculer.
    duree_amortissement_mois INT,
    valeur_residuelle NUMERIC DEFAULT 0,
    -- Dénormalisé depuis entretiens_equipement.prochain_entretien (mis à jour à chaque entretien
    -- loggé) : évite un JOIN/sous-requête pour l'affichage liste + alerte "entretien à venir".
    prochain_entretien DATE,
    notes TEXT,
    deleted_at TIMESTAMP,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Historique des entretiens ; chaque ligne peut générer une dépense (voir routes/immobilisations.js),
-- miroir du même principe que la réception d'une commande fournisseur (routes/fournisseurs.js).
CREATE TABLE entretiens_equipement (
    id SERIAL PRIMARY KEY,
    equipement_id INT REFERENCES equipements(id) ON DELETE CASCADE,
    date_entretien DATE NOT NULL,
    description TEXT,
    cout NUMERIC,
    prochain_entretien DATE,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Ledger des dotations d'amortissement déjà comptabilisées (une dépense postée par ligne) — UNIQUE
-- empêche de comptabiliser deux fois le même mois pour le même équipement si le comptable reclique
-- sur "Calculer les amortissements du mois".
CREATE TABLE amortissements (
    id SERIAL PRIMARY KEY,
    equipement_id INT REFERENCES equipements(id) ON DELETE CASCADE,
    periode DATE NOT NULL, -- 1er jour du mois comptabilisé, ex: 2026-09-01
    montant NUMERIC NOT NULL,
    depense_id INT REFERENCES depenses(id),
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (equipement_id, periode)
);

CREATE INDEX idx_equipements_prochain_entretien ON equipements(prochain_entretien);

-- --------------------------------------------------------
-- 7quater. PAIE (employés, bulletins — coût "main d'œuvre" de l'onglet Comptabilité)
-- --------------------------------------------------------

CREATE TABLE employes (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    secteur_id INT REFERENCES secteurs(id), -- NULL = personnel général (non rattaché à un pôle)
    nom_complet VARCHAR(150) NOT NULL,
    poste VARCHAR(100),
    telephone VARCHAR(30),
    date_embauche DATE,
    date_depart DATE, -- renseignée quand l'employé quitte, sans supprimer l'historique de paie
    salaire_brut_mensuel NUMERIC,
    type_contrat VARCHAR(10) NOT NULL DEFAULT 'MENSUEL' CHECK (type_contrat IN ('MENSUEL', 'JOURNALIER')),
    taux_journalier NUMERIC, -- renseigné seulement pour les journaliers (voir migration-21)
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    notes TEXT,
    deleted_at TIMESTAMP,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Les taux légaux de charges sociales (IPRES/CSS...) ne sont volontairement pas calculés par
-- l'application (évoluent, hors périmètre) : le comptable saisit le montant lui-même par bulletin.
CREATE TABLE bulletins_paie (
    id SERIAL PRIMARY KEY,
    employe_id INT REFERENCES employes(id) ON DELETE CASCADE,
    periode DATE NOT NULL, -- 1er jour du mois payé
    salaire_brut NUMERIC NOT NULL,
    charges_sociales NUMERIC NOT NULL DEFAULT 0,
    salaire_net NUMERIC NOT NULL, -- ce que l'employé perçoit réellement
    statut VARCHAR(20) CHECK (statut IN ('EN_ATTENTE', 'PAYE')) DEFAULT 'EN_ATTENTE',
    date_paiement DATE,
    depense_id INT REFERENCES depenses(id), -- posé au passage EN_ATTENTE -> PAYE (coût = brut + charges)
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (employe_id, periode)
);

-- Pointage des journaliers : une ligne = un jour travaillé (absence de ligne = absent). Alimente
-- le calcul du bulletin de paie (jours_travailles x taux_journalier), fait côté frontend.
CREATE TABLE pointages_journaliers (
    id SERIAL PRIMARY KEY,
    employe_id INT REFERENCES employes(id) ON DELETE CASCADE,
    date_pointage DATE NOT NULL,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (employe_id, date_pointage)
);

-- --------------------------------------------------------
-- 8. SUPPORT CLIENT (SAV)
-- --------------------------------------------------------

CREATE TABLE tickets (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    client_id INT REFERENCES clients(id),
    sujet VARCHAR(150) NOT NULL,
    description TEXT,
    priorite VARCHAR(10) CHECK (priorite IN ('BASSE', 'NORMALE', 'HAUTE', 'URGENTE')) DEFAULT 'NORMALE',
    statut VARCHAR(20) CHECK (statut IN ('OUVERT', 'EN_COURS', 'RESOLU', 'FERME')) DEFAULT 'OUVERT',
    assigne_a INT REFERENCES utilisateurs(id),
    cree_par INT REFERENCES utilisateurs(id),
    deleted_at TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    mis_a_jour_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Fil d'échanges d'un ticket (notes internes + suivi des réponses au client).
-- Auteur d'un message : soit un membre du staff (utilisateur_id), soit le client lui-même via le
-- portail (auteur_client_id) — exactement un des deux est renseigné.
CREATE TABLE ticket_messages (
    id SERIAL PRIMARY KEY,
    ticket_id INT REFERENCES tickets(id) ON DELETE CASCADE,
    utilisateur_id INT REFERENCES utilisateurs(id),
    auteur_client_id INT REFERENCES clients(id),
    message TEXT NOT NULL,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 9. JOURNAL D'AUDIT (traçabilité obligatoire)
-- --------------------------------------------------------

CREATE TABLE audit_logs (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    table_name VARCHAR(50) NOT NULL,
    row_id INT,
    action VARCHAR(20) NOT NULL, -- 'CREATE', 'UPDATE', 'DELETE', 'LOGIN'
    utilisateur_id INT REFERENCES utilisateurs(id),
    details JSONB,
    -- Distingue une action de support (superviseur en impersonation) d'une action normale de
    -- l'admin de la ferme, sans quoi les deux sont indiscernables dans le journal de la ferme
    -- cible — audit sécurité 2026-08-11 (E4). Propagées automatiquement par logAudit() (audit.js)
    -- depuis le jeton en cours, jamais renseignées à la main par un appelant.
    impersonation BOOLEAN NOT NULL DEFAULT FALSE,
    superviseur_id INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- 8. FACTURATION SAAS (Massla facture les fermes clientes — pas leurs propres clients à elles,
--    déjà géré par organisation_paydunya_config/paiements). Géré exclusivement depuis la vue
--    plateforme (routes/plateforme.js, réservée au superviseur) : un admin de ferme normal n'a
--    jamais accès à ces deux tables, voir rls-policies.sql (policies is_plateforme_admin()-only,
--    aucun accès via tenant_id comme pour le reste du schéma).
-- --------------------------------------------------------

CREATE TABLE organisation_abonnement_saas (
    tenant_id INT PRIMARY KEY REFERENCES organisations(id),
    -- Modules auxquels la ferme a réellement accès (Socle Essentiel toujours inclus) : appliqué par
    -- requireAuth(pool, { module }) dans auth.js, voir modulesSaas.js. Contient 'pack_tout_compris'
    -- pour tout ouvrir. Le montant réellement facturé chaque mois reste montant_mensuel, négocié au
    -- cas par cas, jamais recalculé automatiquement à partir de cette liste (chaque ferme peut avoir
    -- un prix différent).
    modules_actifs TEXT[] NOT NULL DEFAULT '{}',
    montant_mensuel INT NOT NULL,
    frais_configuration INT,
    frais_configuration_facture BOOLEAN NOT NULL DEFAULT FALSE,
    actif BOOLEAN NOT NULL DEFAULT TRUE,
    -- Numéro WhatsApp à contacter pour les relances de facturation (voir routes/plateforme.js,
    -- POST .../factures-saas/:id/rappel-whatsapp) — pas forcément le numéro personnel de l'admin,
    -- peut être celui d'un comptable ou autre contact désigné par la ferme pour la facturation.
    telephone_contact VARCHAR(20),
    -- Offre (migration-34) : NULL = ferme sur mesure (modules + prix négocié, comportement historique). Voir modulesSaas.js.
    plan VARCHAR(10) CHECK (plan IS NULL OR plan IN ('ESSAI', 'PRO')),
    essai_debut_le TIMESTAMP,
    essai_fin_le TIMESTAMP,
    source_inscription VARCHAR(10) CHECK (source_inscription IS NULL OR source_inscription IN ('essai', 'demo')),
    converti_pro_le TIMESTAMP,
    -- Rappel J-3 de fin d'essai par WhatsApp (migration-37, rappelFinEssai.js) : un seul par ferme, plafonné en cas d'échec.
    rappel_fin_essai_envoye_le TIMESTAMP,
    rappel_fin_essai_tentatives INT NOT NULL DEFAULT 0,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE factures_saas (
    id SERIAL PRIMARY KEY,
    tenant_id INT REFERENCES organisations(id),
    type VARCHAR(20) CHECK (type IN ('CONFIGURATION', 'ABONNEMENT')) NOT NULL,
    periode VARCHAR(7), -- 'YYYY-MM' pour un abonnement mensuel, NULL pour une facture de configuration
    montant INT NOT NULL,
    statut VARCHAR(20) CHECK (statut IN ('A_PAYER', 'PAYEE', 'EN_RETARD', 'ANNULEE')) NOT NULL DEFAULT 'A_PAYER',
    date_echeance DATE NOT NULL,
    date_paiement TIMESTAMP,
    methode_paiement VARCHAR(30), -- 'WAVE', 'VIREMENT', 'ESPECES', 'AUTRE' (collecte manuelle) ou 'PAYDUNYA' (lien de paiement, voir paiements_saas)
    notes TEXT,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Tentatives de paiement PayDunya d'une facture SaaS (voir migration-27) : plusieurs lignes possibles par
-- facture, chaque token reste résolvable par l'IPN. Accès réservé à la supervision plateforme (RLS).
CREATE TABLE paiements_saas (
    id SERIAL PRIMARY KEY,
    facture_saas_id INT NOT NULL REFERENCES factures_saas(id),
    tenant_id INT NOT NULL REFERENCES organisations(id),
    emetteur_tenant_id INT NOT NULL REFERENCES organisations(id),
    montant INT NOT NULL,
    token VARCHAR(255) NOT NULL UNIQUE,
    reference_interne VARCHAR(100) NOT NULL,
    url_paiement TEXT NOT NULL,
    statut VARCHAR(20) NOT NULL DEFAULT 'EN_ATTENTE' CHECK (statut IN ('EN_ATTENTE', 'VALIDE', 'ECHOUE', 'DOUBLON')),
    date_paiement TIMESTAMP,
    cree_par INT REFERENCES utilisateurs(id),
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- AVIS PUBLICS (site vitrine massla.sn/decouvrir)
-- --------------------------------------------------------
-- Avis laissés par les visiteurs du site vitrine — délibérément SANS tenant_id : un avis ne
-- concerne aucune ferme cliente précise, c'est un visiteur qui commente son expérience. Donnée globale
-- à la plateforme, pas au tenant : RLS actif mais avec des policies dédiées sans notion de tenant
-- (voir rls-policies.sql et migration-32 : sans elles, tout INSERT du formulaire public est rejeté). Un
-- formulaire public sans validation humaine est une invitation au spam/contenu abusif — approuve
-- vaut FALSE par défaut, seul un superviseur peut publier (routes/plateforme.js), jamais le visiteur
-- lui-même (routes/avis.js force approuve=FALSE côté serveur, ignore toute valeur envoyée).
-- token_approbation_hash : approbation en un clic depuis l'email de notification (routes/avis.js),
-- même pattern que utilisateurs.email_verification_token_hash — jeton en clair envoyé par email,
-- seul son hash SHA-256 est stocké ; effacé après usage (lien à usage unique).
CREATE TABLE avis_publics (
    id SERIAL PRIMARY KEY,
    nom VARCHAR(100) NOT NULL,
    nom_ferme VARCHAR(100),
    note SMALLINT NOT NULL CHECK (note BETWEEN 1 AND 5),
    commentaire VARCHAR(600) NOT NULL,
    approuve BOOLEAN NOT NULL DEFAULT FALSE,
    token_approbation_hash VARCHAR(64),
    token_approbation_expire_le TIMESTAMP,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- --------------------------------------------------------
-- DEMANDES DE CONTACT (formulaire public massla.sn/decouvrir, migration-38)
-- --------------------------------------------------------
-- Globale, SANS tenant_id (le visiteur n'a pas encore de ferme) ; policies dédiées réservées à erp_app (rls-policies.sql).
CREATE TABLE demandes_contact (
    id SERIAL PRIMARY KEY,
    nom VARCHAR(100) NOT NULL,
    email VARCHAR(255), -- facultatif depuis migration-39 (une demande « pro » vient d'un compte d'essai sans e-mail)
    whatsapp VARCHAR(30),
    tenant_id INT REFERENCES organisations(id), -- migration-39 : ferme d'origine d'une demande « pro » (NULL pour un visiteur)
    preference VARCHAR(20),
    secteurs VARCHAR(100),
    nom_ferme VARCHAR(100),
    ville VARCHAR(50),
    source VARCHAR(10) NOT NULL DEFAULT 'demo',
    traitee BOOLEAN NOT NULL DEFAULT FALSE,
    cree_le TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ==============================================================================
-- INDEX POUR OPTIMISER LES PERFORMANCES DES REQUÊTES DU DASHBOARD
-- ==============================================================================
CREATE INDEX idx_commandes_statut ON commandes(statut);
CREATE INDEX idx_releves_lot_date ON releves_journaliers(lot_id, date_releve);
CREATE INDEX idx_clients_type ON clients(type_client);
CREATE INDEX idx_paiements_statut ON paiements(statut);
CREATE INDEX idx_audit_table_row ON audit_logs(table_name, row_id);
CREATE INDEX idx_tickets_statut ON tickets(statut);
