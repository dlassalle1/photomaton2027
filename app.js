// Photomaton 2027 — moteur de capture v4
//
// ★ Corrections du 31/12 (2e passe, retours de Damien sur Android) :
//
//   BUG 4 — LA PHOTO SORTAIT TOUTE NOIRE, avec seulement le filigrane.
//           ★ Cause : `createImageBitmap(blob)` sur le résultat de `takePhoto()`.
//             Sur Chrome Android ce chemin rend un bitmap dont les dimensions sont
//             bonnes mais dont TOUS les pixels sont noirs. Bug connu de la
//             combinaison takePhoto + createImageBitmap.
//           ★ Correctif : on passe par une <img> avec URL.createObjectURL(blob).
//             Le décodeur d'image du navigateur gère le JPEG du capteur nativement,
//             et applique l'orientation EXIF — que drawImage seul ignore.
//           ★ takePhoto() reste la SOURCE (résolution capteur maximale) :
//             c'est seulement le DÉCODAGE qui change.
//
//   BUG 5 — LE FILIGRANE NE S'ADAPTAIT PAS À LA TAILLE DE L'IMAGE.
//           ★ Cause : le cadre était dessiné étiré sur (0,0,W,H), où W venait de
//             la source. Le cadre 1920x1080 était donc étiré n'importe comment —
//             trop grand, décor coupé.
//           ★ Correctif : on calcule la position du cadre à partir de SON ratio
//             natif, centré, sans jamais le déformer.
//
//   DEMANDE — GROS BOUTON ROUGE ROND, séparé, style appareil photo.  (voir index.html)
//   DEMANDE — la photo reste affichée 5 secondes après la prise.
//   DEMANDE — la photo doit aller dans DCIM.  ★ Impossible depuis une page web :
//             le navigateur choisit le dossier (Download/). Ce qu'on PEUT faire :
//             nommer proprement le fichier + proposer le PARTAGE natif Android,
//             dont le menu « Enregistrer dans Photos » écrit dans la galerie.

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const video = $('video');
  const overlay = $('overlay');
  const fallback = $('fallback');
  const statusEl = $('status');
  const snapBtn = $('snap');
  const countEl = $('count');
  const lastEl = $('last');
  const main = $('main');
  const resultat = $('resultat');
  const photoFinale = $('photoFinale');

  const RATIO = 16 / 9;

  let stream = null;
  let facing = 'user';
  let deviceId = null;
  let cameras = [];
  let indexCamera = 0;
  let photo = null;
  let busy = false;
  let dernierBlob = null;
  let minuteurApercu = null;

  const msg = (s) => { statusEl.textContent = s; };

  // ───────────────────────────────────────────────────────────────────────
  //  Cartographier les caméras
  // ───────────────────────────────────────────────────────────────────────
  async function cartographierCameras() {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return [];
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      const out = [];
      for (const c of cams) {
        const label = (c.label || '').toLowerCase();
        let orient = null;
        if (/front|face|selfie|user|avant/.test(label)) orient = 'user';
        else if (/back|rear|arri|environment|dos|wide|tele|macro|ultra/.test(label)) orient = 'environment';
        out.push({ deviceId: c.deviceId, label: c.label || '(sans nom)', orient });
      }
      return out;
    } catch (_) {
      return [];
    }
  }

  function choisirPour(mode) {
    const candidats = cameras.filter((c) => c.orient === mode);
    if (candidats.length) return candidats[indexCamera % candidats.length];
    return null;
  }

  async function contraintes(mode) {
    const cam = choisirPour(mode);
    if (cam && cam.deviceId) {
      deviceId = cam.deviceId;
      return {
        audio: false,
        video: {
          deviceId: { exact: cam.deviceId },
          width: { ideal: 3840 },
          height: { ideal: 2160 },
        },
      };
    }
    deviceId = null;
    return {
      audio: false,
      video: {
        facingMode: { ideal: mode },
        width: { ideal: 3840 },
        height: { ideal: 2160 },
      },
    };
  }

  function stop() {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Démarrer la caméra
  // ───────────────────────────────────────────────────────────────────────
  async function camera() {
    stop();
    photo = null;
    fallback.style.display = 'none';
    snapBtn.disabled = true;
    msg('Ouverture de la caméra…');

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw Error('Caméra indisponible : cette page doit être servie en HTTPS.');
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia(await contraintes(facing));
      } catch (e1) {
        msg('Réglage précis refusé, ouverture en mode standard…');
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facing } },
        });
      }

      video.srcObject = stream;
      await video.play();

      const track = stream.getVideoTracks()[0];
      const reglages = track.getSettings ? track.getSettings() : {};
      const w = reglages.width || video.videoWidth;
      const h = reglages.height || video.videoHeight;

      const vraiMode = reglages.facingMode || facing;
      video.classList.toggle('mirror', vraiMode === 'user');

      snapBtn.disabled = false;
      const nom = vraiMode === 'user' ? 'frontale' : 'arrière';
      msg(`Prêt · ${nom} · ${w}×${h}`);
    } catch (e) {
      msg('Caméra indisponible : ' + e.message + ' — utilise « Importer une photo ».');
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ BUG 4 — décodage par <img>, jamais createImageBitmap
  // ───────────────────────────────────────────────────────────────────────
  function chargerImage(url) {
    return new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = () => rej(Error("Décodage de l'image impossible."));
      img.src = url;
    });
  }

  async function capturerSource() {
    if (photo) {
      return { type: 'image', data: photo, w: photo.naturalWidth, h: photo.naturalHeight };
    }
    if (!stream) throw Error('Aucune caméra active.');

    const track = stream.getVideoTracks()[0];

    if (typeof window.ImageCapture === 'function') {
      // ★ takePhoto() = résolution capteur MAXIMALE
      try {
        const ic = new window.ImageCapture(track);
        const blob = await ic.takePhoto();
        const url = URL.createObjectURL(blob);
        try {
          const img = await chargerImage(url);
          return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, max: true, url };
        } catch (_) {
          URL.revokeObjectURL(url);   // décodage raté : on essaie plus bas
        }
      } catch (_) { /* takePhoto refusé par l'appareil */ }

      try {
        const ic = new window.ImageCapture(track);
        const bmp = await ic.grabFrame();
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        const url = c.toDataURL('image/jpeg', 0.95);
        const img = await chargerImage(url);
        return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, url };
      } catch (_) { /* on continue */ }
    }

    // Dernier recours : instantané du flux vidéo
    const c = document.createElement('canvas');
    c.width = video.videoWidth || 1280;
    c.height = video.videoHeight || 720;
    c.getContext('2d').drawImage(video, 0, 0);
    const url = c.toDataURL('image/jpeg', 0.95);
    const img = await chargerImage(url);
    return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, url };
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Dessiner en « cover »
  // ───────────────────────────────────────────────────────────────────────
  function drawCover(ctx, source, sw, sh, W, H, flip) {
    const scale = Math.max(W / sw, H / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    const x = (W - dw) / 2;
    const y = (H - dh) / 2;
    ctx.save();
    if (flip) {
      ctx.translate(W, 0);
      ctx.scale(-1, 1);
      ctx.drawImage(source, -x - dw, y, dw, dh);
    } else {
      ctx.drawImage(source, x, y, dw, dh);
    }
    ctx.restore();
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ BUG 5 — LE CADRE À SA PROPRE TAILLE, JAMAIS DÉFORMÉ
  //
  //  Avant : ctx.drawImage(overlay, 0, 0, W, H) — étirement arbitraire.
  //  Maintenant : on part du ratio NATIF du cadre (1920x1080) et on cherche
  //  la plus grande taille qui rentre dans le canvas, centrée. Le cadre n'est
  //  jamais étiré : ses décors (lunettes, boule disco, « 2027 ») restent
  //  proportionnés à la photo.
  // ───────────────────────────────────────────────────────────────────────
  function poserCadre(ctx, W, H) {
    const nw = overlay.naturalWidth;
    const nh = overlay.naturalHeight;
    if (!nw || !nh) return;

    const ratioCadre = nw / nh;
    const ratioCanvas = W / H;

    let dw, dh;
    if (ratioCanvas > ratioCadre) {
      dh = H;                 // le canvas est plus large : on cale sur la hauteur
      dw = H * ratioCadre;
    } else {
      dw = W;                 // le canvas est plus haut : on cale sur la largeur
      dh = W / ratioCadre;
    }
    const x = (W - dw) / 2;
    const y = (H - dh) / 2;

    ctx.drawImage(overlay, x, y, dw, dh);
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Prendre la photo
  // ───────────────────────────────────────────────────────────────────────
  async function take() {
    if (busy || (!stream && !photo)) return;
    busy = true;
    snapBtn.disabled = true;

    try {
      if (stream) {
        for (let n = 5; n >= 1; n--) {
          countEl.textContent = n;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      countEl.textContent = '';

      const src = await capturerSource();

      // ★ On travaille à la LARGEUR de la source, avec un plancher à 1920.
      const W = Math.round(Math.max(1920, src.w || 1920));
      const H = Math.round(W / RATIO);

      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);

      const flip = !photo && video.classList.contains('mirror');
      drawCover(ctx, src.data, src.w, src.h, W, H, flip);

      // Attendre que le cadre soit décodé
      if (!overlay.complete || !overlay.naturalWidth) {
        await new Promise((res) => {
          overlay.onload = res;
          overlay.onerror = res;
          if (overlay.complete && overlay.naturalWidth) res();
        });
      }
      poserCadre(ctx, W, H);

      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
      if (!blob) throw Error('Enregistrement impossible.');
      dernierBlob = blob;

      if (src.url && src.url.startsWith('blob:')) URL.revokeObjectURL(src.url);

      const url = URL.createObjectURL(blob);

      // ★ La photo s'affiche et RESTE 5 secondes
      photoFinale.src = url;
      lastEl.src = url;
      lastEl.style.display = 'block';
      resultat.style.display = 'block';
      $('viewlast').disabled = false;
      $('save').disabled = false;
      $('partager').style.display = (navigator.canShare ? 'inline-block' : 'none');
      try { resultat.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}

      if (minuteurApercu) clearTimeout(minuteurApercu);
      minuteurApercu = setTimeout(() => {
        resultat.style.display = 'none';
        msg('Photo enregistrée. Appuie sur « Dernière photo » pour la revoir.');
      }, 5000);

      telecharger();

      const mo = (blob.size / 1048576).toFixed(1);
      msg(`Photo prête · ${W}×${H} · ${mo} Mo`);
    } catch (e) {
      msg('Erreur : ' + e.message);
    } finally {
      countEl.textContent = '';
      busy = false;
      snapBtn.disabled = false;
    }
  }

  function nomFichier() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return 'Photomaton2027_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
           '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.jpg';
  }

  function telecharger() {
    if (!dernierBlob) return;
    const url = URL.createObjectURL(dernierBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = nomFichier();
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ★ Partage natif : sur Android, le menu propose « Enregistrer dans Photos »,
  //   ce qui écrit dans la galerie (DCIM) plutôt que dans Téléchargements.
  async function partager() {
    if (!dernierBlob || !navigator.canShare) return;
    try {
      const file = new File([dernierBlob], nomFichier(), { type: 'image/jpeg' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: 'Photomaton 2027' });
      } else {
        msg("Le partage de fichiers n'est pas disponible ici.");
      }
    } catch (e) {
      if (e.name !== 'AbortError') msg('Partage annulé ou indisponible.');
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Les boutons
  // ───────────────────────────────────────────────────────────────────────
  $('start').addEventListener('click', async () => {
    cameras = await cartographierCameras();
    await camera();
  });

  $('switch').addEventListener('click', async () => {
    facing = facing === 'user' ? 'environment' : 'user';
    const duMode = cameras.filter((c) => c.orient === facing);
    if (duMode.length > 1) indexCamera++;
    cameras = await cartographierCameras();
    await camera();
  });

  $('pick').addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    stop();
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      photo = img;
      fallback.src = url;
      fallback.style.display = 'block';
      snapBtn.disabled = false;
      msg(`Photo chargée · ${img.naturalWidth}×${img.naturalHeight}`);
    };
    img.onerror = () => msg('Impossible de lire cette image.');
    img.src = url;
  });

  $('full').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      await main.requestFullscreen();
      document.documentElement.classList.add('fs');
      if (screen.orientation && screen.orientation.lock) {
        screen.orientation.lock('landscape').catch(() => {});
      }
    } catch (e) {
      msg('Plein écran non autorisé : ' + e.message);
    }
  });

  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement) {
      document.documentElement.classList.remove('fs');
      if (screen.orientation && screen.orientation.unlock) {
        try { screen.orientation.unlock(); } catch (_) {}
      }
    }
  });

  $('save').addEventListener('click', telecharger);
  $('partager').addEventListener('click', partager);

  $('viewlast').addEventListener('click', () => {
    if (minuteurApercu) clearTimeout(minuteurApercu);
    resultat.style.display = 'block';
    try { resultat.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}
  });

  $('fermer').addEventListener('click', () => {
    resultat.style.display = 'none';
  });

  snapBtn.addEventListener('click', take);
  window.addEventListener('pagehide', stop);
})();
