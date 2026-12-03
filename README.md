# Zap Web

Zap Web est un lecteur IPTV qui s'ouvre dans le navigateur, façon Netflix. C'est la
version « localhost » de [Zap](https://github.com/Kira35s/Zap) : un petit serveur
tourne sur ton ordinateur, et tu ouvres **http://localhost:8974** dans le navigateur.

*English: a browser-based IPTV player (Xtream Codes, M3U, XMLTV guide). Run
`python3 server.py`, open http://localhost:8974. Needs Python 3.8+ and ffmpeg. The UI
is in French.*

> Zap Web ne fournit **aucune chaîne ni aucun contenu**. Il lit l'abonnement IPTV ou
> la playlist M3U que tu lui donnes. À toi de n'utiliser que des sources que tu as le
> droit de regarder.

## Fonctionnalités

- **Accueil** : grande bannière, puis des rangées « Reprendre », « Chaînes regardées
  récemment », « Ma liste », nouveautés films et séries, et les catégories du fournisseur.
- **TV en direct** : les chaînes par catégorie, avec l'émission en cours, sa barre
  d'avancement et l'émission suivante.
- **Guide TV** : une grille horaire sur 12 heures.
- **Films et Séries** : catégories, tri (récents, A→Z, notes, année), fiche détaillée
  (résumé, casting, bande-annonce), saisons et épisodes, épisode suivant automatique.
- **Recherche** dans tout le catalogue (touche `/`).
- **Lecteur** : avance et recul, reprise là où tu t'étais arrêté, changement de chaîne
  avec ↑/↓, choix de la piste audio et des sous-titres texte, plein écran.
- **Ma liste** : favoris pour les chaînes, les films et les séries.
- Plusieurs sources possibles : **Xtream Codes** et **playlists M3U**, avec un guide
  **XMLTV** fourni par le fournisseur ou une adresse de ton choix.

## Installation

Il faut seulement **Python 3.8 ou plus récent**, **ffmpeg** (avec `ffprobe`) et un
navigateur récent (Chrome, Chromium, Edge, Firefox, Brave…). Il n'y a aucune
bibliothèque Python à installer.

| Système | Commande |
|---|---|
| Arch / Omarchy | `sudo pacman -S --needed python ffmpeg` |
| Debian / Ubuntu | `sudo apt install python3 ffmpeg` |
| Fedora | `sudo dnf install python3 ffmpeg` (ffmpeg complet : dépôt RPM Fusion) |
| macOS | `brew install python ffmpeg` |
| Windows | `winget install Python.Python.3.12 Gyan.FFmpeg` (rouvrir le terminal ensuite) |

Récupère ensuite le code :

```sh
git clone https://github.com/Kira35s/zap-web.git
cd zap-web
```

## Lancement

```sh
python3 server.py
```

Ouvre ensuite **http://localhost:8974**. Pour arrêter le serveur, fais `Ctrl+C`.
Sous Windows, la commande est `python server.py`.

Sous Linux, `bin/zap-web` démarre le serveur en arrière-plan (s'il ne tourne pas déjà)
et ouvre le navigateur. Ce script a besoin de `curl` et de `xdg-open`.

### Options

| Option | Effet |
|---|---|
| `--port 9000` | Change le port (8974 par défaut). La variable `ZAP_PORT` fait la même chose. |
| `--lan` | Écoute sur toutes les interfaces : le serveur devient accessible depuis la télé, le téléphone, etc., à l'adresse `http://<ip-du-pc>:8974`. **Il n'y a pas de mot de passe** : n'utilise cette option que sur un réseau de confiance. |

## Premier lancement

1. Si tu n'as encore aucune source, la page **Réglages** s'ouvre toute seule.
2. Choisis le type de source :
   - **Xtream Codes** : l'adresse du serveur (`http://exemple.com:8080`), ton
     identifiant et ton mot de passe. Un lien `get.php` ou `player_api.php` complet
     fonctionne aussi.
   - **Playlist M3U** : l'adresse de la playlist (`https://…/playlist.m3u`).
3. Guide XMLTV (facultatif) : laisse vide pour utiliser celui du fournisseur.
4. Clique sur **Enregistrer**. Le premier téléchargement du catalogue peut prendre une
   minute pour les gros abonnements. Le guide TV se charge ensuite en arrière-plan.

Si l'appli de bureau Zap est installée sur la même machine, ses sources
(`~/.config/zap/sources.json`) sont copiées au premier lancement. Le fichier
d'origine n'est jamais modifié.

## Raccourcis du lecteur

| Touche | Action |
|---|---|
| Espace / K | Lecture / pause |
| ← / → | Reculer de 10 s / avancer de 30 s |
| ↑ / ↓ | Chaîne précédente / suivante (en direct), sinon volume |
| F ou double-clic | Plein écran |
| M | Couper ou rétablir le son |
| N | Épisode suivant |
| Échap | Fermer le lecteur |
| / | Rechercher (hors lecteur) |

## Comment ça marche

```
navigateur  ⇄  server.py (localhost)  ⇄  fournisseur IPTV
                     │
                   ffmpeg : le flux est remis en MP4 fragmenté
```

- `server.py` utilise uniquement la bibliothèque standard de Python. Il télécharge le
  catalogue (gardé en cache 12 h), lit le guide XMLTV au fil du téléchargement et sert
  l'interface du dossier `web/` (HTML, CSS et JavaScript, sans étape de compilation).
- Les navigateurs ne savent pas lire directement les flux IPTV (MPEG-TS, MKV, son
  AC3 ou DTS). **ffmpeg** les remet en MP4 fragmenté : la vidéo est copiée telle
  quelle et le son est converti en AAC stéréo, ce qui demande très peu de processeur.
- **HEVC / H.265** : si le navigateur ne sait pas le décoder, Zap Web le détecte et
  convertit la vidéo en H.264 à la volée (libx264). Le démarrage prend alors quelques
  secondes de plus et le processeur travaille davantage. Les chaînes concernées sont
  retenues et démarrent directement converties la fois suivante. Dans
  **Réglages › Lecture › Conversion vidéo**, tu peux choisir *Toujours* ou *Jamais*.
- Il n'y a **qu'un seul flux à la fois**, parce que les fournisseurs limitent souvent
  le nombre de connexions simultanées. Lancer une vidéo arrête la précédente.
- **Sous-titres** : seuls les sous-titres texte (SRT, ASS, WebVTT…) sont pris en
  charge. Les sous-titres en image (PGS, VobSub) ne le sont pas.

### Où sont les données

| Chemin | Contenu |
|---|---|
| `~/.config/zap-web/sources.json` | Sources, **mots de passe compris** (en clair, sur ta machine uniquement) |
| `~/.config/zap-web/state.json` | Ma liste, points de reprise, chaînes récentes, réglages |
| `~/.cache/zap-web/` | Catalogue, guide et fiches en cache (supprimable sans risque) |

Les variables `XDG_CONFIG_HOME` et `XDG_CACHE_HOME` sont respectées. Ma liste et les
reprises sont stockées sur le serveur : elles sont donc partagées par tous les
navigateurs qui s'y connectent.

## Démarrage automatique (Linux, systemd)

Crée le fichier `~/.config/systemd/user/zap-web.service` en adaptant le chemin :

```ini
[Unit]
Description=Zap Web

[Service]
ExecStart=/usr/bin/python3 %h/zap-web/server.py
Restart=on-failure

[Install]
WantedBy=default.target
```

Puis lance `systemctl --user enable --now zap-web`.

## Dépannage

| Problème | Piste |
|---|---|
| « ffmpeg est requis » | ffmpeg n'est pas installé ou n'est pas dans le `PATH`. |
| `Address already in use` | Zap Web tourne déjà, ou le port est pris : utilise `--port`. |
| « le serveur a refusé l'identifiant ou le mot de passe » | Vérifie la source dans Réglages. |
| Du son mais pas d'image | Vidéo HEVC : la conversion se lance toute seule après quelques secondes. Sinon, mets *Conversion vidéo* sur *Toujours*. |
| « Impossible de lire ce flux » | Le fournisseur ne répond pas, ou ton abonnement est déjà utilisé sur un autre appareil. |
| Guide vide | Le guide se télécharge après le catalogue et peut prendre une minute. Certaines chaînes n'ont pas d'identifiant de guide. |
| Catalogue pas à jour | Réglages › Données › **Actualiser**. |

Les messages du serveur s'affichent dans le terminal. Avec `bin/zap-web`, ils sont
écrits dans `~/.local/state/zap-web/server.log`.

## Licence

MIT, voir [LICENSE](LICENSE). Les icônes viennent de Material Design Icons de Google
(licence Apache 2.0).
