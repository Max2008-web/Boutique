# 📞 Agent vocal IA autonome et reprogrammable

Un employé commercial IA qui **reçoit et passe de vrais appels** (Twilio), **converse en temps réel** (Gemini Live API),
**prend des rendez-vous** (Google Calendar / Outlook), **envoie SMS, devis et liens de paiement**, mémorise chaque client
et **se reprogramme entièrement par simple message** — sans jamais vous passer un client au téléphone.

```
 Téléphone ⇄ Twilio ──(webhooks signés)──► Serveur Node.js ◄──► SQLite (CRM, mémoire, tâches, historique)
                │                              │  ▲
                └─ Media Streams (WebSocket) ──┤  └─ moteur de tâches + campagnes + déclencheurs
                   µ-law 8 kHz                 ├─► Gemini Live (WebSocket) : PCM 16 kHz ⇄ 24 kHz, outils, interruptions
                                               ├─► Google Calendar / Outlook (créneaux réels, anti double-réservation)
   Vous (SMS ou tableau de bord) ─────────────►└─► Assistant propriétaire (Gemini texte) : message → config/campagne/tâche
```

Un seul processus, une seule base de fichier (`data/agent.db`), **3 dépendances** (`express`, `ws`, `exceljs`). Aucun SDK Twilio/Google :
tout passe par les API REST/WebSocket officielles, donc rien à compiler et peu de choses à casser.

---

## 🚀 Démarrage en 10 minutes

**Il vous faut :** Node.js ≥ 22.13 · un compte [Twilio](https://console.twilio.com) avec un numéro (voix + SMS) · une clé [Gemini](https://aistudio.google.com/apikey) · une URL publique HTTPS.

```bash
cd voice-agent
npm install
npm run setup          # crée .env avec ADMIN_TOKEN et OWNER_PIN aléatoires
```

1. **Remplissez `.env`** (6 valeurs) : `PUBLIC_URL`, `OWNER_PHONE` (votre mobile), `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `GEMINI_API_KEY`.
2. **URL publique** — au choix :
   - *Test immédiat depuis votre PC* : `cloudflared tunnel --url http://localhost:8080` (ou `ngrok http 8080`) → copiez l'URL `https://…` dans `PUBLIC_URL`.
   - *Production* : n'importe quel hébergeur Node/Docker avec **volume persistant** (Fly.io, Railway, Render, VPS à ~5 €/mois). Un `Dockerfile` est fourni ; montez `/data`.
3. **Lancez** : `npm start`
4. **Branchez Twilio automatiquement** : `npm run configure-twilio`
5. **Vérifiez tout pour de vrai** : `npm run doctor` — teste la clé Gemini, ouvre une vraie session Live, contrôle le compte et les webhooks Twilio, l'agenda, l'URL publique.
   `npm run doctor -- --fix` choisit tout seul un modèle Live disponible sur votre clé.
6. **Premier contact** : envoyez un SMS « Bonjour » à votre numéro Twilio **depuis votre mobile** (`OWNER_PHONE`) → l'assistant répond. Puis appelez le numéro : l'agent décroche.

Tableau de bord : `https://votre-url/` (mot de passe = `ADMIN_TOKEN`).

### Google Calendar (recommandé, 5 min)
1. [Google Cloud Console](https://console.cloud.google.com) → créez un projet → activez **Google Calendar API** (et **Google Sheets API** pour importer des feuilles).
2. *IAM → Comptes de service* → créez-en un → *Clés* → **JSON** → collez le contenu (sur une ligne), ou son chemin, dans `GOOGLE_SERVICE_ACCOUNT_JSON`.
3. Dans Google Agenda → *Paramètres de l'agenda → Partager avec des personnes* → ajoutez l'e-mail du compte de service avec « **Apporter des modifications aux événements** ».
4. `GOOGLE_CALENDAR_ID` = l'adresse de cet agenda. `npm run doctor` confirme l'accès.

Sans Google configuré, les rendez-vous sont gérés dans la base locale (sans double-réservation) — l'agent fonctionne, mais rien n'apparaît dans votre agenda.
**Outlook / Microsoft 365** : renseignez `OUTLOOK_*` (application Azure avec permission *Calendars.ReadWrite*). **Autre agenda** (Calendly, CalDAV…) : `registerCalendarProvider(nom, {configured, busy, createEvent, updateEvent, deleteEvent})` dans `src/calendar/index.js`.

---

## 🌐 Mettre l'agent en ligne (URL publique permanente)

L'agent doit tourner sur un serveur **toujours allumé** qui accepte les WebSockets (pas Vercel/Netlify). Le plus simple, **Render** (~7 $/mois, plan *Starter* + disque) :

1. Poussez ce dépôt sur GitHub (déjà fait) → [render.com](https://render.com) → **New → Blueprint** → choisissez le dépôt et la branche.
2. Render lit `render.yaml` et vous demande les valeurs : `OWNER_PHONE`, `OWNER_PIN`, `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `GEMINI_API_KEY` (`ADMIN_TOKEN` est généré : copiez-le depuis l'onglet *Environment*).
3. À la fin du déploiement, votre URL est `https://agent-vocal-ia.onrender.com` : le tableau de bord est à cette adresse.
4. **Rien d'autre à faire** : au démarrage, l'agent détecte son URL, **branche tout seul les webhooks Twilio** de votre numéro et **choisit un modèle Gemini Live disponible** si celui par défaut a été retiré. Le journal (onglet *Logs*) affiche `Démarrage : {…}`.
5. Vérifiez : `npm run doctor` en local avec les mêmes clés (ou regardez les *Logs*), puis appelez votre numéro.

Railway, Fly.io ou un VPS fonctionnent aussi (variables identiques ; l'URL est détectée via `RAILWAY_PUBLIC_DOMAIN` / `FLY_APP_NAME`, sinon définissez `PUBLIC_URL`). Mettez toujours `DB_PATH` sur un **volume persistant** (sans cela, CRM, historique et campagnes sont perdus à chaque redéploiement).

## 💬 Reprogrammer l'agent par message

Par **SMS depuis votre mobile** (`OWNER_PHONE`, + `OWNER_PIN` en début de message si défini) ou dans l'onglet **Assistant** du tableau de bord.
Exemples — l'assistant les transforme en configuration, règles, campagnes, tâches et déclencheurs :

| Vous écrivez | Ce qui se passe |
|---|---|
| « Présente mon offre de création de sites internet à 750 € » | offre et tarif officiels mis à jour (l'agent ne cite que ceux-là) |
| « Propose une réduction maximale de 10 % » | plafond appliqué **en code** : au-delà → validation écrite |
| « Adopte un ton plus sympathique et commercial » | ton modifié pour tous les prochains appels |
| « Appelle cette liste de 100 entreprises : … » (liste collée, fichier envoyé, ou lien Google Sheets) | campagne créée, contacts dédoublonnés, file persistante, appels dans les horaires autorisés |
| « Rappelle les prospects intéressés demain » | campagne programmée avec les contacts CRM au statut *intéressé* |
| « Accompagne chaque client jusqu'au paiement » | objectif + relances + déclencheur sur devis impayé |
| « Envoie un résumé par SMS après chaque appel » | résumé client (avec son accord) et/ou compte rendu écrit pour vous |
| « Ne me transfère jamais aucun appel » / « Active le transfert vers le standard au 01… » | transfert désactivé / activé (jamais vers votre numéro si interdit) |
| « Change complètement d'activité et deviens réceptionniste pour un hôtel » | nouveau profil complet (base de connaissances vidée si demandé) — **les infos factuelles (tarifs, horaires) vous sont demandées, jamais inventées** |
| « Suspends la campagne 3 » / « Reprends » / « Arrête la campagne » | contrôle des campagnes |
| « Annule la dernière modification » / « Restaure la version 4 » | **tout est versionné et réversible** (onglet Configuration) |
| `STOP` | **arrêt d'urgence** : raccroche tout, met tout en pause, bloque appels et SMS sortants. `REPRENDRE` relance |

Commandes qui marchent **même si l'IA est indisponible** : `STOP`, `REPRENDRE`, `OUI 12`, `NON 12`.

### Vous ne parlez jamais aux clients
Si une décision vous revient (remise > 10 %, prix sur mesure, question sans réponse en base), l'agent vous écrit : *« 🔔 Validation #12 … Répondez OUI 12 ou NON 12 »*.
Dès votre réponse, **l'agent reprend lui-même le dossier** : crée le devis validé, l'envoie par SMS (ou rappelle le client) avec la décision exacte.
Le transfert vers un humain existe pour **les autres entreprises** (`transfer.enabled`, destinations, jamais vers le propriétaire par défaut) mais est **désactivé** dans la configuration initiale.

---

## 🧠 Ce que fait le système

- **Voix** : session Gemini Live par appel, conversion µ-law 8 kHz ⇄ PCM 16/24 kHz (rééchantillonnage filtré en flux), interruption instantanée (`clear` Twilio), reprise de session et reconnexion automatique avec tampon audio, détection de répondeur (AMD Twilio + consigne), détection de silence, durée maximale par appel, voix et langues configurables.
- **Campagnes** : file persistante, tentatives et délais configurables, anti-doublon (même numéro, appel en cours, intervalle minimal), pause automatique si plafond atteint, **reprise après redémarrage**, rapport final par SMS.
- **Rendez-vous** : créneaux calculés sur les *vraies* disponibilités (agenda + base), réservation sous verrou, report/annulation, confirmation + rappels SMS, **appel automatique à l'heure du rendez-vous** (mode `agent_call`) ; chaque événement contient nom, entreprise, téléphone, e-mail, besoins, budget, date, et le **résumé de la conversation** ajouté après l'appel.
- **Ventes** : devis à prix du catalogue (le modèle ne peut pas fixer un prix), page de devis publique `/q/<jeton>`, lien de paiement Stripe optionnel (webhook signé) ou instructions manuelles, statut de paiement **vérifié** avant toute affirmation.
- **Après chaque appel** : compte rendu structuré (besoins, budget, objections, suite), mise à jour du CRM, mémoire à long terme, relance intelligente, SMS récapitulatif construit **uniquement à partir de faits enregistrés** (devis, rendez-vous, liens, coordonnées) et envoyé **si le client a accepté**.
- **Autonomie** : file de tâches persistante (retries, backoff, reprise après crash), déclencheurs (« 48 h après un devis non payé, relance par SMS »), webhooks d'entrée (`POST /hooks/lead` : un formulaire de votre site → l'agent rappelle) et de sortie signés (CRM, Zapier, Make…), réponses SMS autonomes aux clients.

## 🔒 Sécurité, conformité, contrôle

| Sujet | Mesure |
|---|---|
| Clés | uniquement dans `.env` (droits 600), masquées dans les logs, jamais en base |
| Propriétaire | SMS accepté seulement depuis `OWNER_PHONE` **et** signature Twilio valide, + `OWNER_PIN` optionnel ; tableau de bord par `ADMIN_TOKEN` (comparaison à temps constant, blocage après 10 échecs) |
| Webhooks | signature Twilio/Stripe vérifiée ; flux média authentifié par HMAC par appel |
| Arrêt d'urgence | bouton + SMS `STOP` : coupe les appels, pause les campagnes, bloque tout sortant ; les appels entrants reçoivent un message d'indisponibilité |
| Plafonds | dépense/jour, dépense/mois, appels/jour (estimations `COST_*` ajustables), durée max par appel, concurrence |
| Consentements | SMS seulement avec accord enregistré ; `STOP` par SMS ou oral → liste de refus définitive ; particuliers non appelés sans consentement ; pays autorisés (`ALLOWED_COUNTRY_CODES`) ; horaires d'appel (par défaut lun–ven 10–13 h / 14–20 h, Paris) |
| Transparence | l'agent se présente comme assistante IA dès la première phrase et le confirme si on lui demande |
| Injection | l'interlocuteur n'est qu'une donnée : règles critiques appliquées **en code** (prix, remises, transfert, DNC, consentement), pas seulement dans le prompt |
| Données | RGPD : export (`GET /api/contacts/:id/export`), effacement (`DELETE`), purge automatique des transcriptions (`DATA_RETENTION_DAYS`), journal d'audit |

> ⚖️ **À votre charge** : le démarchage téléphonique est réglementé (en France : Bloctel pour les particuliers, créneaux horaires, consentement pour les automates d'appel et la prospection automatisée, information RGPD ; ailleurs : TCPA/FCC aux États-Unis où une voix IA exige un consentement préalable…). Les réglages par défaut sont prudents (B2B uniquement, particuliers bloqués sans opt-in, heures légales, refus respectés) mais **ils ne remplacent pas un conseil juridique** : vérifiez la licéité de vos campagnes (listes, base légale, mention de l'IA, transcription) avant de lancer à grande échelle, et activez les *Geo permissions* Twilio des pays visés.

---

## 🏢 Réutiliser et commercialiser pour d'autres entreprises

- **Une instance par entreprise** (recommandé : 1 conteneur + 1 volume + 1 numéro Twilio chacune) : chaque client a sa base, ses clés, son agenda, son propriétaire, ses horaires, ses tarifs, ses règles de transfert, **et se reprogramme lui-même par SMS**. Aucune reconstruction : même image Docker, un `.env` par client. Restaurants, hôtels, immobilier, garages, secrétariat, service client… = un message (« deviens réceptionniste d'un restaurant : … »).
- Une plateforme **multi-locataires dans un seul processus** (base partagée) demanderait une colonne `tenant_id` et un routage par numéro appelé : la structure modulaire (`profile`, `crm`, `campaigns`, `calendar/*`) s'y prête, mais ce n'est **pas** fait ici.

## 🔌 Étendre

| Besoin | Où |
|---|---|
| Nouvel agenda | `registerCalendarProvider()` — `src/calendar/index.js` |
| Nouvel outil appelable par l'agent en pleine conversation | tableau retourné par `buildAgentTools()` — `src/agent-tools.js` |
| Nouvelle commande pour le propriétaire | `ownerTools()` — `src/owner.js` |
| Nouvelle tâche de fond | `registerHandler(type, fn)` + `enqueue()` — `src/scheduler.js` |
| Brancher un outil externe | webhooks sortants (`WEBHOOK_URLS`) et entrants (`POST /hooks/lead`), API REST `/api/*` (voir `src/api.js`) |

## ✅ Tests et état de validation

`npm test` — **49 tests** : conversion audio, normalisation des numéros, import CSV/Excel, configuration versionnée, devis et validations, conformité, scheduler, calendrier (double réservation), campagnes (reprise, arrêt d'urgence), assistant propriétaire, webhooks signés, Stripe, post-appel, et **un pont complet** entre un faux client Twilio Media Streams et un faux serveur Gemini Live (interruption, outils, fin d'appel, transfert, reconnexion avec reprise de session).

**Ce qui n'a pas pu être validé ici** (aucune clé ni numéro dans l'environnement de développement) : un appel téléphonique réel, la qualité/latence de la voix Gemini, Google Calendar et Stripe contre leurs vrais services. Seul le point d'entrée Gemini Live a été sondé en réel (la connexion WebSocket aboutit jusqu'à l'authentification). Les noms de champs du *setup* Live ont été vérifiés contre le document de découverte officiel de l'API ; les noms de modèles évoluent, d'où `npm run doctor`.

**Premier test conseillé** : `npm run doctor`, puis appelez votre numéro Twilio depuis votre mobile, puis lancez une campagne d'**un seul contact** (vous-même) avant toute liste réelle. Consultez les transcriptions dans l'onglet *Appels*.

## 💶 Coûts d'exploitation
Hébergement ~5 €/mois, numéro Twilio, minutes voix et SMS Twilio, tokens Gemini Live. Les plafonds utilisent des **estimations** (`COST_*` dans `.env`) à régler d'après votre grille Twilio ; la facture réelle fait foi.

## Dépannage rapide
- *« Webhook rejeté (signature invalide) »* → `PUBLIC_URL` doit être exactement l'URL vue par Twilio (https, sans slash final).
- *Appel sortant échoue (21215)* → activez les permissions géographiques du pays dans Twilio. *Compte d'essai* → seuls les numéros vérifiés sont appelables.
- *Silence / agent muet* → `npm run doctor` (modèle Live, voix, quota).
- *L'agent ne répond pas à vos SMS* → l'expéditeur doit être exactement `OWNER_PHONE`.
