// Photomaton 2027 — moteur de capture v3
// ★ Corrections du 31/12 (trois bugs signalés par Damien sur Android) :
//
//   BUG 1 — la caméra restait bloquée sur l'ARRIÈRE.
//           Cause : j'avais mis un coefficient x2 sur les caméras arrière dans
//           `choisirCamera()`, et « Changer de caméra » effaçait le deviceId mais
//           rappelait la même fonction → l'arrière était re-choisi à chaque fois.
//           Correctif : le choix de l'utilisateur est PRIORITAIRE sur la résolution.
//           La frontale est le défaut, et la bascule inverse vraiment.
//
//   BUG 2 — en plein écran, plus de bouton pour prendre la photo.
//           Cause : requestFullscreen() était appelé sur `#stage`, le div de la vidéo.
//           Les contrôles sont en DEHORS de ce div → ils disparaissent.
//           Correctif : on met le <main> ENTIER en plein écran (vidéo + boutons).
//
//   BUG 3 — la photo était introuvable après la prise.
//           Cause : a.download seul. Sur Android, Chrome enregistre dans Download/
//           sans toujours notifier, et en navigation privée il ne garde rien.
//           Correctif : on AFFICHE la photo en grand dans la page, avec un bouton
//           « Enregistrer » explicite, et on garde le téléchargement automatique.
//
// ★ ET LA TECHNIQUE DE FOND, conservée : ImageCapture.takePhoto() au lieu de
//   drawImage(video). drawImage ne prend qu'un instantané du FLUX VIDÉO (720p/1080p).
//   takePhoto() utilise « the highest available photographic camera resolution »
//   (doc Chrome). Sur un téléphone récent : 12 à 50 Mpx au lieu de 2 Mpx.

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
  const stage = $('stage');
  const main = $('main');
  const resultat = $('resultat');
  const photoFinale = $('photoFinale');

  // ★ 16:9 — le cadre néon est en 1920x1080. On ne le déforme jamais.
  const RATIO = 16 / 9;

  let stream = null;
  let facing = 'user';        // ★ FRONTALE par défaut
  let deviceId = null;
  let cameras = [];           // liste avec orientation devinée
  let indexCamera = 0;
  let photo = null;
  let busy = false;
  let dernierBlob = null;

  const msg = (s) => { statusEl.textContent = s; };

  // ───────────────────────────────────────────────────────────────────────
  //  Cartographier les caméras, sans jamais imposer le choix
  // ───────────────────────────────────────────────────────────────────────
  async function cartographierCameras() {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return [];
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      const out = [];
      for (const c of cams) {
        const label = (c.label || '').toLowerCase();
        // On devine l'orientation par le label. Label vide → on ne devine RIEN
        // et on laissera facingMode décider : plus sûr que de mal deviner.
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
    return null;   // on laisse facingMode décider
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

  // ───────────────────────────────────────────────────────────────────────
  //  Démarrer la caméra
  // ───────────────────────────────────────────────────────────────────────
  function stop() {
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
  }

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
        // Repli : sans deviceId, juste facingMode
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
      msg(`Prêt · caméra ${nom} · ${w}×${h} — appuie sur « Prendre une photo ».`);
    } catch (e) {
      msg('Caméra indisponible : ' + e.message + ' — utilise « Importer une photo ».');
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ LA CAPTURE : takePhoto() d'abord, drawImage() en dernier recours
  // ───────────────────────────────────────────────────────────────────────
  async function capturerSource() {
    if (photo) {
      return { type: 'image', data: photo, w: photo.naturalWidth, h: photo.naturalHeight };
    }
    if (!stream) throw Error('Aucune caméra active.');

    const track = stream.getVideoTracks()[0];

    if (typeof window.ImageCapture === 'function') {
      try {
        const ic = new window.ImageCapture(track);
        const blob = await ic.takePhoto();
        const bmp = await createImageBitmap(blob);
        return { type: 'bitmap', data: bmp, w: bmp.width, h: bmp.height, max: true };
      } catch (_) { /* certains appareils refusent takePhoto */ }
      try {
        const ic = new window.ImageCapture(track);
        const bmp = await ic.grabFrame();
        return { type: 'bitmap', data: bmp, w: bmp.width, h: bmp.height };
      } catch (_) { /* on continue */ }
    }

    return { type: 'video', data: video, w: video.videoWidth, h: video.videoHeight };
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Dessiner en « cover » dans le cadre 16:9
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
      const largeur = Math.max(1920, Math.min(src.w || 1920, 6000));
      const W = Math.round(largeur);
      const H = Math.round(largeur / RATIO);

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

      // Le cadre néon, étiré exactement en 16:9
      if (!overlay.complete || !overlay.naturalWidth) {
        await new Promise((res, rej) => {
          overlay.onload = res;
          overlay.onerror = rej;
          if (overlay.complete && overlay.naturalWidth) res();
        }).catch(() => {});
      }
      if (overlay.naturalWidth) {
        ctx.drawImage(overlay, 0, 0, W, H);
      }

      // ★ JPEG qualité 0.95
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
      if (!blob) throw Error('Enregistrement impossible.');
      dernierBlob = blob;

      const url = URL.createObjectURL(blob);

      // ★ BUG 3 CORRIGÉ : la photo s'AFFICHE en grand dans la page.
      photoFinale.src = url;
      lastEl.src = url;
      lastEl.style.display = 'block';
      resultat.style.display = 'block';
      $('viewlast').disabled = false;
      $('save').disabled = false;
      try { resultat.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch (_) {}

      // Et on tente le téléchargement automatique en plus
      telecharger();

      const mo = (blob.size / 1048576).toFixed(1);
      msg(`Photo prête · ${W}×${H} · ${mo} Mo — affichée ci-dessous, appuie sur « Enregistrer » si besoin.`);
    } catch (e) {
      msg('Erreur : ' + e.message);
    } finally {
      countEl.textContent = '';
      busy = false;
      snapBtn.disabled = false;
    }
  }

  function telecharger() {
    if (!dernierBlob) return;
    const url = URL.createObjectURL(dernierBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'Photomaton-2027-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jpg';
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Les boutons
  // ───────────────────────────────────────────────────────────────────────
  $('start').addEventListener('click', async () => {
    cameras = await cartographierCameras();
    await camera();
  });

  $('switch').addEventListener('click', async () => {
    // ★ BUG 1 CORRIGÉ : on inverse vraiment le mode, la résolution ne décide plus.
    const avant = facing;
    facing = facing === 'user' ? 'environment' : 'user';
    const duMode = cameras.filter((c) => c.orient === facing);
    if (duMode.length > 1) indexCamera++;
    cameras = await cartographierCameras();
    msg(`Bascule ${avant === 'user' ? 'frontale → arrière' : 'arrière → frontale'}…`);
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
      msg(`Photo chargée · ${img.naturalWidth}×${img.naturalHeight} — appuie sur « Prendre une photo ».`);
    };
    img.onerror = () => msg('Impossible de lire cette image.');
    img.src = url;
  });

  // ★ BUG 2 CORRIGÉ : plein écran sur le <main> ENTIER, pas sur la scène.
  //   La scène ne contient pas les boutons — d'où « plus de bouton ».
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

  $('viewlast').addEventListener('click', async () => {
    try {
      await photoFinale.requestFullscreen();
    } catch (e) {
      msg('Affichage plein écran indisponible : ' + e.message);
    }
  });

  $('fermer').addEventListener('click', () => {
    resultat.style.display = 'none';
  });

  snapBtn.addEventListener('click', take);
  window.addEventListener('pagehide', stop);
})();
