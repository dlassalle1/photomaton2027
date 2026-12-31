// Photomaton 2027 — moteur de capture
// ★ Objectif : résolution photo MAXIMALE, plein écran Android, caméra arrière la plus résolue.
//
// ★ LA TECHNIQUE QUI CHANGE TOUT : ImageCapture.takePhoto() au lieu de drawImage(video).
//   drawImage ne prend qu'un instantané du FLUX VIDÉO (720p ou 1080p sur Android).
//   takePhoto() utilise "the highest available photographic camera resolution"
//   (doc Chrome : developers.google.com/blog/imagecapture). Sur un téléphone récent,
//   c'est 12 à 50 Mpx au lieu de 2 Mpx.
//   → On essaie takePhoto(), et on retombe sur grabFrame() puis drawImage() si absente.
//
// ★ DEUXIÈME POINT : on demande la RÉSOLUTION RÉELLE du capteur via getCapabilities(),
//   au lieu de deviner 1920x1080. Un capteur 4000x3000 rend un aperçu bien meilleur
//   et un cadrage plus juste.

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

  // ★ 16:9 — le cadre néon est en 1920x1080. On ne le déforme jamais.
  const RATIO = 16 / 9;

  let stream = null;
  let facing = 'environment';   // ★ arrière par défaut : meilleure qualité, pas de miroir
  let deviceId = null;
  let photo = null;             // image importée
  let busy = false;
  let resolutionReelle = null;

  const msg = (s) => { statusEl.textContent = s; };

  // ───────────────────────────────────────────────────────────────────────
  //  Le canvas de rendu : on choisit la taille selon ce qu'on a capturé
  // ───────────────────────────────────────────────────────────────────────
  function tailleRendu(w, h) {
    // On garde le 16:9 du cadre, à la plus grande largeur possible.
    // Si la source est plus large que 16:9, on rogne les côtés. Sinon on rogne haut/bas.
    const largeur = Math.max(1920, Math.min(w || 1920, 6000));
    return { W: Math.round(largeur), H: Math.round(largeur / RATIO) };
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ Trouver la caméra arrière LA PLUS RÉSOLUE
  //  enumerateDevices() donne les deviceId. On teste les capacités de chacune
  //  et on prend le max de pixels. Sur Android il y a souvent 4-5 capteurs
  //  (grand angle, télé, macro…) et celui par défaut n'est pas le meilleur.
  // ───────────────────────────────────────────────────────────────────────
  async function choisirCamera() {
    try {
      if (!navigator.mediaDevices?.enumerateDevices) return null;
      const devices = await navigator.mediaDevices.enumerateDevices();
      const cams = devices.filter((d) => d.kind === 'videoinput');
      if (!cams.length) return null;

      // On essaie chaque caméra, on mesure sa résolution max, on garde la meilleure.
      let meilleure = null;
      let meilleurScore = 0;

      for (const cam of cams) {
        try {
          const s = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: { deviceId: { exact: cam.deviceId } },
          });
          const track = s.getVideoTracks()[0];
          const caps = track.getCapabilities ? track.getCapabilities() : {};
          const wMax = (caps.width && caps.width.max) || 0;
          const hMax = (caps.height && caps.height.max) || 0;
          const score = wMax * hMax;
          // Une caméra arrière a un label qui contient "back" ou "arrière" sur Android
          const label = (cam.label || '').toLowerCase();
          const estArriere = /back|arri|rear|environment|dos/.test(label);
          const scoreFinal = score * (estArriere ? 2 : 1);   // ★ priorité à l'arrière
          s.getTracks().forEach((tr) => tr.stop());

          if (scoreFinal > meilleurScore) {
            meilleurScore = scoreFinal;
            meilleure = { deviceId: cam.deviceId, w: wMax, h: hMax, label: cam.label };
          }
        } catch (_) { /* capteur occupé : on l'ignore */ }
      }
      return meilleure;
    } catch (_) {
      return null;
    }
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
        throw Error(
          'Caméra indisponible : cette page doit être servie en HTTPS. ' +
          'Utilise « Importer une photo » en attendant.'
        );
      }

      // ★ On demande d'abord les capacités réelles du capteur
      let contraintes;
      const meilleure = await choisirCamera();

      if (meilleure && meilleure.w && meilleure.h) {
        resolutionReelle = { w: meilleure.w, h: meilleure.h };
        deviceId = meilleure.deviceId;
        contraintes = {
          audio: false,
          video: {
            deviceId: { exact: deviceId },
            // ★ On demande la résolution MAX du capteur, pas 1920x1080.
            width: { ideal: meilleure.w },
            height: { ideal: meilleure.h },
            // ★ et pas de contrainte de ratio : on rognera nous-mêmes en 16:9
          },
        };
      } else {
        contraintes = {
          audio: false,
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 3840 },
            height: { ideal: 2160 },
          },
        };
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia(contraintes);
      } catch (e) {
        // ★ Repli : si la contrainte exacte échoue (deviceId instable), on relâche
        msg('Réglage précis impossible, ouverture en mode standard…');
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: facing } },
        });
      }

      video.srcObject = stream;
      await video.play();

      // Le miroir seulement si c'est la caméra frontale
      const track = stream.getVideoTracks()[0];
      const reglages = track.getSettings ? track.getSettings() : {};
      video.classList.toggle('mirror', facing === 'user' && !deviceId);

      const w = reglages.width || video.videoWidth;
      const h = reglages.height || video.videoHeight;
      resolutionReelle = { w, h };

      snapBtn.disabled = false;
      const nomCam = (track.label || '').slice(0, 40);
      msg(`Prêt · ${w}×${h}${nomCam ? ' · ' + nomCam : ''} — appuie sur « Prendre une photo ».`);
    } catch (e) {
      msg(
        'Caméra indisponible : ' + e.message +
        ' — Depuis un fichier local, la caméra est bloquée par le navigateur. ' +
        'Utilise « Importer une photo » : la composition reste entièrement locale.'
      );
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ LA CAPTURE : takePhoto() d'abord, drawImage() en dernier recours
  // ───────────────────────────────────────────────────────────────────────
  async function capturerSource() {
    // Cas 1 : une photo importée
    if (photo) {
      return { type: 'image', data: photo, w: photo.naturalWidth, h: photo.naturalHeight };
    }
    if (!stream) throw Error('Aucune caméra active.');

    const track = stream.getVideoTracks()[0];

    // ★ Cas 2 : ImageCapture.takePhoto() — LA RÉSOLUTION PHOTO MAXIMALE
    if (typeof window.ImageCapture === 'function') {
      try {
        const ic = new window.ImageCapture(track);
        const blob = await ic.takePhoto();
        const bmp = await createImageBitmap(blob);
        return { type: 'bitmap', data: bmp, w: bmp.width, h: bmp.height, max: true };
      } catch (e) {
        // Certains appareils refusent takePhoto : on continue avec grabFrame
      }
      try {
        const ic = new window.ImageCapture(track);
        const bmp = await ic.grabFrame();
        return { type: 'bitmap', data: bmp, w: bmp.width, h: bmp.height };
      } catch (_) { /* on tombe sur drawImage */ }
    }

    // Cas 3 : drawImage sur la vidéo (qualité du flux, pas du capteur)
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
      // Compte à rebours
      if (stream) {
        for (let n = 5; n >= 1; n--) {
          countEl.textContent = n;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      countEl.textContent = '';

      const src = await capturerSource();
      const { W, H } = tailleRendu(src.w, src.h);

      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, W, H);

      const flip = !photo && facing === 'user' && !deviceId;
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

      // ★ JPEG qualité 0.95 : le maximum utile sans gonfler le fichier
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
      if (!blob) throw Error('Enregistrement impossible.');

      // Téléchargement
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Photomaton-2027-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jpg';
      document.body.append(a);
      a.click();
      a.remove();

      lastEl.src = url;
      lastEl.style.display = 'block';
      $('viewlast').disabled = false;

      const mo = (blob.size / 1048576).toFixed(1);
      msg(
        `Photo créée · ${W}×${H} · ${mo} Mo` +
        (src.max ? ' · qualité capteur maximale' : '') +
        ' — vérifie le téléchargement.'
      );
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (e) {
      msg('Erreur : ' + e.message);
    } finally {
      countEl.textContent = '';
      busy = false;
      snapBtn.disabled = false;
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Les boutons
  // ───────────────────────────────────────────────────────────────────────
  $('start').addEventListener('click', camera);

  $('switch').addEventListener('click', () => {
    // ★ On bascule vraiment : on efface le deviceId pour laisser le facingMode choisir
    deviceId = null;
    facing = facing === 'user' ? 'environment' : 'user';
    camera();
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

  $('full').addEventListener('click', async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else {
        await stage.requestFullscreen();
        // ★ Sur Android, on demande le paysage pour que le cadre 16:9 remplisse l'écran
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock('landscape').catch(() => {});
        }
      }
    } catch (e) {
      msg('Plein écran non autorisé : ' + e.message);
    }
  });

  $('viewlast').addEventListener('click', async () => {
    try {
      await lastEl.requestFullscreen();
    } catch (e) {
      msg('Affichage plein écran indisponible : ' + e.message);
    }
  });

  snapBtn.addEventListener('click', take);
  window.addEventListener('pagehide', stop);

  // ★ Reprendre la caméra au retour d'arrière-plan (Android coupe le flux)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !stream && !photo) {
      // on ne relance pas tout seul : on demande le clic, pour ne pas vider la batterie
    }
  });
})();
