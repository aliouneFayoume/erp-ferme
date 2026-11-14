#!/usr/bin/env bash
# Vérifie que l'application répond (health check public) et envoie une notification push via
# ntfy.sh (service gratuit, sans compte, topic non listé) si elle est injoignable. Ne notifie PAS
# quand tout va bien, pour éviter le bruit — seulement en cas de panne détectée.
set -uo pipefail

URL="https://massla.sn/api/health"
# Anciennement codé en dur ici, sans même lecture d'environnement (contrairement à backup.sh qui
# était déjà paramétrable) — un topic ntfy.sh est public par défaut, quiconque lisant l'historique
# du dépôt pouvait s'y abonner ou y publier de fausses alertes. Constat audit sécurité 2026-08-11 ;
# secret régénéré le 2026-08-12 — voir DEPLOIEMENT.md pour le définir dans server/.env (le service
# systemd (erp-ferme-monitor.service) le charge désormais via EnvironmentFile).
if [ -z "${NTFY_TOPIC:-}" ]; then
    echo "NTFY_TOPIC doit être défini dans server/.env (voir DEPLOIEMENT.md)." >&2
    exit 1
fi

if ! curl -fsS --max-time 10 "$URL" > /dev/null; then
    curl -s \
        -H "Title: ERP Ferme Massla — hors ligne" \
        -H "Priority: urgent" \
        -H "Tags: warning,rotating_light" \
        -d "$URL ne répond pas ($(date -u +%Y-%m-%dT%H:%M:%SZ))." \
        "https://ntfy.sh/$NTFY_TOPIC" > /dev/null
fi

# Expiration du certificat TLS (incident 2026-11-07 : le certificat a expiré sans alerte claire, le renouvellement automatique
# échouait depuis des jours). On lit le certificat réellement SERVI (celui que voient les visiteurs), pas le fichier sur disque.
# Une alerte par jour à partir de 14 jours restants (timer toutes les 2 h : on ne notifie qu'à l'heure 08 UTC), à chaque passage
# à partir de 3 jours. Une lecture impossible (réseau, openssl) n'alerte pas : le contrôle de santé ci-dessus couvre déjà ce cas.
FIN_CERT=$(echo | openssl s_client -connect massla.sn:443 -servername massla.sn 2>/dev/null | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
if [ -n "$FIN_CERT" ]; then
    JOURS_RESTANTS=$(( ($(date -u -d "$FIN_CERT" +%s) - $(date -u +%s)) / 86400 ))
    if [ "$JOURS_RESTANTS" -le 3 ] || { [ "$JOURS_RESTANTS" -le 14 ] && [ "$(date -u +%H)" = "08" ]; }; then
        curl -s \
            -H "Title: Certificat TLS massla.sn bientôt expiré" \
            -H "Priority: urgent" \
            -H "Tags: warning,lock" \
            -d "Le certificat expire dans $JOURS_RESTANTS jour(s) ($FIN_CERT). Vérifier erp-ferme-renew.service (journalctl -u erp-ferme-renew)." \
            "https://ntfy.sh/$NTFY_TOPIC" > /dev/null
    fi
fi
