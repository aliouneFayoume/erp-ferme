-- ==============================================================================
-- MIGRATION 47 — Spéculation d'un lot avicole (chair, poulette, ponte, reproducteurs)
-- ==============================================================================
-- Retour d'un vétérinaire, président de l'IPAS (2026-12) : tous les lots de volailles étaient suivis de la même façon.
--
-- Avec l'âge à l'arrivée : des pondeuses achetées à 18 semaines n'ont pas l'âge du lot créé aujourd'hui.
--
-- 100% additif : deux colonnes nullables (NULL = non précisée, comportement historique), aucune ligne existante modifiée,
-- aucune policy RLS à toucher (lots_production est déjà sous tenant_isolation).
-- À appliquer AVANT de déployer le code qui l'utilise.
-- ==============================================================================

ALTER TABLE lots_production ADD COLUMN IF NOT EXISTS speculation VARCHAR(20)
    CHECK (speculation IS NULL OR speculation IN ('CHAIR', 'POULETTE', 'PONTE', 'REPRO_CHAIR', 'REPRO_PONTE'));

ALTER TABLE lots_production ADD COLUMN IF NOT EXISTS age_arrivee_semaines INT
    CHECK (age_arrivee_semaines IS NULL OR (age_arrivee_semaines >= 0 AND age_arrivee_semaines <= 150));

INSERT INTO schema_migrations (nom) VALUES ('migration-47-speculation-avicole.sql')
ON CONFLICT (nom) DO NOTHING;
