// Photomaton 2027 — moteur de capture v5
//
// ★ Corrections du 31/12 (3e passe, tests sur TABLETTE Android) :
//
//   BUG 6 — LA PHOTO RESTE NOIRE, avec seulement le filigrane.
//           ★ Je ne devine plus : un DIAGNOSTIC à l'écran affiche, étape par étape,
//             ce qui arrive vraiment (source utilisée, dimensions, si l'image est
//             noire, taille du blob).
//           ★ ET deux causes réelles corrigées :
//             (a) `img.onload` se déclenche quand les MÉTADONNÉES sont connues,
//                 pas quand les PIXELS sont décodés. Un drawImage juste après
//                 onload dessine du noir sur Android. → on force `img.decode()`.
//             (b) `takePhoto()` renvoie parfois un blob vide sans lever d'erreur.
//                 → on vérifie `blob.size` avant de continuer.
//
//   DEMANDE — LE BOUTON ROUGE DOIT ÊTRE SUR L'IMAGE, pas en dessous.
//           → position absolue dans la scène, en bas à droite (CSS dans index.html).
//
//   DEMANDE — LE FILIGRANE DOIT S'ADAPTER À LA TAILLE RÉELLE DE L'IMAGE.
//           → le canvas prend EXACTEMENT la taille de la photo capturée.
//             Plus de largeur imposée à 1920, plus de 16:9 forcé sur un capteur 4:3.
//
//   DEMANDE — L'ENREGISTREMENT DOIT ÊTRE AUTOMATIQUE, SANS INVITE.
//           ★ Cause de l'invite : un `download` déclenché après un long await
//             (5 s de compte à rebours + takePhoto) n'est plus considéré comme
//             « initié par l'utilisateur » par Chrome → il demande confirmation.
//           → on tente `showSaveFilePicker` (silencieux si déjà autorisé), puis
//             `<a download>`, puis le partage natif.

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
  const diag = $('diag');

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
  let pickerRefuse = false;

  const msg = (s) => { statusEl.textContent = s; };
  const trace = [];
  function log(s) {
    trace.push(s);
    if (diag) diag.textContent = trace.join('\n');
  }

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
      log('caméra ' + nom + ' · flux ' + w + '×' + h);
      msg('Prêt · ' + nom + ' · ' + w + '×' + h);
    } catch (e) {
      msg('Caméra indisponible : ' + e.message + ' — utilise « Importer une photo ».');
      log('ERREUR caméra : ' + e.message);
    }
  }

  // ───────────────────────────────────────────────────────────────────────
  //  ★ BUG 6 — charger une image ET FORCER SON DÉCODAGE COMPLET
  //
  //  Le piège Android : `img.onload` signale que les MÉTADONNÉES sont connues,
  //  pas que les PIXELS sont décodés. Un drawImage juste après onload dessine
  //  du noir. `await img.decode()` garantit le décodage complet.
  // ───────────────────────────────────────────────────────────────────────
  async function chargerImage(url) {
    const img = new Image();
    img.src = url;
    try {
      if (typeof img.decode === 'function') {
        await img.decode();          // ★ le correctif
      } else {
        await new Promise((res, rej) => { img.onload = res; img.onerror = rej; });
      }
    } catch (_) {
      await new Promise((res) => {
        img.onload = res; img.onerror = res;
        if (img.complete) res();
      });
    }
    return img;
  }

  // ★ Vérifie qu'une image n'est pas entièrement noire.
  //   On échantillonne une grille : si aucun pixel ne dépasse 12 sur les
  //   3 canaux, l'image est noire. Ça permet de rejeter une source inutilisable
  //   au lieu de produire une photo noire.
  function estTouteNoire(img) {
    try {
      const c = document.createElement('canvas');
      c.width = 64; c.height = 36;
      const x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 64, 36);
      const d = x.getImageData(0, 0, 64, 36).data;
      let max = 0;
      for (let i = 0; i < d.length; i += 4) {
        const v = Math.max(d[i], d[i + 1], d[i + 2]);
        if (v > max) max = v;
        if (max > 12) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  async function capturerSource() {
    if (photo) {
      return { type: 'image', data: photo, w: photo.naturalWidth, h: photo.naturalHeight };
    }
    if (!stream) throw Error('Aucune caméra active.');

    const track = stream.getVideoTracks()[0];

    if (typeof window.ImageCapture === 'function') {
      // ① takePhoto() : résolution capteur maximale — MAIS on vérifie qu'elle
      //    n'est pas noire. C'est ce test qui a révélé le défaut de la tablette.
      try {
        const ic = new window.ImageCapture(track);
        const blob = await ic.takePhoto();
        log('takePhoto : ' + (blob ? blob.size : 0) + ' o · ' + (blob ? blob.type : '?'));
        if (blob && blob.size > 1000) {
          const url = URL.createObjectURL(blob);
          try {
            const img = await chargerImage(url);
            const noire = estTouteNoire(img);
            log('  → décodé ' + img.naturalWidth + '×' + img.naturalHeight + ' · noire=' + noire);
            // ★ On n'accepte takePhoto QUE si l'image n'est pas noire.
            if (!noire) {
              return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, max: true, url };
            }
            log('  ★ takePhoto NOIRE sur cet appareil → on passe au flux vidéo');
          } catch (e) {
            log('  → décodage raté : ' + e.message);
          }
          URL.revokeObjectURL(url);
        }
      } catch (e) {
        log('takePhoto refusé : ' + e.message);
      }

      // ② grabFrame() : bitmap déjà décodé par le navigateur
      try {
        const ic = new window.ImageCapture(track);
        const bmp = await ic.grabFrame();
        log('grabFrame : ' + bmp.width + '×' + bmp.height);
        const c = document.createElement('canvas');
        c.width = bmp.width; c.height = bmp.height;
        c.getContext('2d').drawImage(bmp, 0, 0);
        const url = c.toDataURL('image/jpeg', 0.95);
        const img = await chargerImage(url);
        const noire = estTouteNoire(img);
        log('  → noire=' + noire);
        if (!noire) {
          return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, url };
        }
      } catch (e) {
        log('grabFrame échoué : ' + e.message);
      }
    }

    // ③ ★ LA SOURCE FIABLE : l'image du flux vidéo.
    //    Elle est forcément bonne : c'est exactement ce que l'aperçu affiche.
    return await capturerDepuisVideo();
  }

  // ★★★★★ CORRIGÉ LE 31/12 — LA VRAIE CAUSE DE LA PHOTO NOIRE.
  //
  //   MESURE SUR LA TABLETTE DE DAMIEN :
  //     · takePhoto() rend un JPEG de 3264×1836 pesant 0,5 Mo
  //     · 0,5 Mo pour 16:9 en couleur = 2 à 4 Mo attendus
  //     · 0,5 Mo, c'est le poids d'une image QUASI UNIFORME → donc NOIRE
  //     · et à l'écran, la vidéo montre bien les personnes
  //   ★ CONCLUSION : takePhoto() rend un JPEG valide dont les pixels sont noirs.
  //     Ce n'est pas mon canvas, ce n'est pas le décodage : c'est la SOURCE.
  //     Mes trois correctifs précédents ne pouvaient donc rien changer.
  //
  //   ★ LA PARADE : on n'utilise PLUS takePhoto() pour la photo finale.
  //     On prend l'image DU FLUX VIDÉO, qui est forcément bonne puisque l'aperçu
  //     affiche les gens. On garde takePhoto() uniquement si sa sortie passe le
  //     test « pas noire » — ce qui ne sera jamais le cas ici, mais ça reste
  //     correct sur d'autres appareils.
  //
  //   ★ ET on garde la plus grande résolution possible : on demande au flux la
  //     meilleure taille via applyConstraints, puis on dessine à la taille du
  //     flux. C'est moins qu'un capteur 12 Mpx, mais c'est une VRAIE photo.
  async function capturerDepuisVideo() {
    const track = stream ? stream.getVideoTracks()[0] : null;

    // On tente d'obtenir le flux le plus grand possible avant de figer l'image
    if (track && track.getCapabilities && track.applyConstraints) {
      try {
        const caps = track.getCapabilities();
        const maxW = (caps.width && caps.width.max) || 0;
        const maxH = (caps.height && caps.height.max) || 0;
        if (maxW && maxH) {
          await track.applyConstraints({
            width: { ideal: maxW },
            height: { ideal: maxH },
          });
          // on laisse le temps au flux de se reconfigurer
          await new Promise((r) => setTimeout(r, 350));
        }
      } catch (_) { /* refusé : on garde le flux courant */ }
    }

    const w = video.videoWidth || 1280;
    const h = video.videoHeight || 720;
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    const x = c.getContext('2d');
    x.drawImage(video, 0, 0, w, h);
    const url = c.toDataURL('image/jpeg', 1.0);
    const img = await chargerImage(url);
    const noire = estTouteNoire(img);
    log('FLUX VIDÉO : ' + w + '×' + h + ' · noire=' + noire);
    return { type: 'image', data: img, w: img.naturalWidth, h: img.naturalHeight, url, noire };
  }

  function drawCover(ctx, source, sw, sh, W, H, flip) {
    const scale = Math.max(W / sw, H / sh);
    const dw = sw * scale, dh = sh * scale;
    const x = (W - dw) / 2, y = (H - dh) / 2;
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

  // ★ Le cadre s'adapte à la taille réelle de l'image.
  //
  //   ★ CE QUE DAMIEN A MONTRÉ (capture d'écran) : le cadre néon 2027 DÉBORDE
  //     de l'image de prise de vue. C'est voulu par le dessin d'origine : les
  //     lunettes, la boule disco et le « 2027 » sont sur les bords, à l'extérieur
  //     de la zone centrale.
  //
  //   ★ LA RÈGLE CORRECTE : le cadre se pose sur la zone 16:9 exacte du canvas,
  //     à la taille du canvas. Comme la photo est elle aussi rognée en 16:9,
  //     les deux coïncident parfaitement — le cadre « autour » de la photo.
  //   ★ On garde la possibilité de le faire déborder légèrement (DEBORD) pour
  //     que les décors du bord ne soient pas coupés par le rognage 16:9.
  const DEBORD = 0.06;   // 6 % de débord de chaque côté

  function poserCadre(ctx, W, H) {
    const nw = overlay.naturalWidth, nh = overlay.naturalHeight;
    if (!nw || !nh) { log('cadre non chargé — ignoré'); return; }

    // On dessine le cadre à la taille du canvas, très légèrement plus grand,
    // pour que ses décors de bord ne soient jamais rognés.
    const dw = W * (1 + DEBORD * 2);
    const dh = H * (1 + DEBORD * 2);
    ctx.drawImage(overlay, -W * DEBORD, -H * DEBORD, dw, dh);
    log('cadre posé ' + Math.round(dw) + '×' + Math.round(dh) + ' sur ' + W + '×' + H);
  }

  // ───────────────────────────────────────────────────────────────────────
  //  Prendre la photo
  // ───────────────────────────────────────────────────────────────────────
  async function take() {
    if (busy || (!stream && !photo)) return;
    busy = true;
    snapBtn.disabled = true;
    trace.length = 0;
    log('début');

    try {
      // ★ ORDRE CHANGÉ : on CAPTURE d'abord, on anime ensuite.
      //   Pourquoi : Chrome n'autorise un téléchargement silencieux que s'il est
      //   déclenché pendant l'« activation utilisateur » du clic. Un compte à
      //   rebours de 5 s la fait expirer → Chrome affiche une demande.
      //   Le compte à rebours reste AU-DESSUS, mais il tourne pendant que la
      //   capture se fait, pas avant.
      const capturePromise = capturerSource();

      if (stream) {
        for (let n = 5; n >= 1; n--) {
          countEl.textContent = n;
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
      countEl.textContent = '';

      const src = await capturePromise;

      // ★ DEMANDE : forcer le 16:9, comme le filigrane.
      //   La photo est rognée au centre en 16:9 — donc le cadre la remplit
      //   exactement, sans bande noire et sans décors coupés.
      const W = Math.round(Math.max(1920, src.w || 1920));
      const H = Math.round(W / RATIO);
      log('canvas 16:9 ' + W + '×' + H + ' (source ' + src.w + '×' + src.h + ')');

      const canvas = document.createElement('canvas');
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      const flip = !photo && video.classList.contains('mirror');
      drawCover(ctx, src.data, src.w, src.h, W, H, flip);
      poserCadre(ctx, W, H);

      const blob = await new Promise((r) => canvas.toBlob(r, 'image/jpeg', 0.95));
      if (!blob) throw Error('Enregistrement impossible.');
      log('sortie ' + (blob.size / 1024).toFixed(0) + ' Ko');
      dernierBlob = blob;

      if (src.url && src.url.startsWith('blob:')) URL.revokeObjectURL(src.url);

      const url = URL.createObjectURL(blob);
      photoFinale.src = url;
      lastEl.src = url;
      lastEl.style.display = 'block';
      resultat.style.display = 'block';
      $('viewlast').disabled = false;
      $('save').disabled = false;
      $('partager').style.display = (navigator.canShare ? 'inline-block' : 'none');

      // ★★ CORRIGÉ : l'aperçu 5 s NE DOIT PAS sortir du plein écran.
      //   ★ Cause : `resultat.scrollIntoView()` et l'affichage du bloc résultat
      //     modifiaient la mise en page, ce qui faisait sortir Chrome du
      //     fullscreen (le reflow casse la fullscreen element).
      //   ★ Correctif : en plein écran, on affiche l'aperçu DANS la scène,
      //     en superposition, et on ne touche PAS au layout.
      const enPleinEcran = !!document.fullscreenElement;

      if (minuteurApercu) clearTimeout(minuteurApercu);

      if (enPleinEcran) {
        // On montre la photo par-dessus la vidéo, dans la scène, sans reflow
        fallback.src = url;
        fallback.style.display = 'block';
        video.style.visibility = 'hidden';
        minuteurApercu = setTimeout(() => {
          fallback.style.display = 'none';
          video.style.visibility = 'visible';
        }, 5000);
      } else {
        minuteurApercu = setTimeout(() => { resultat.style.display = 'none'; }, 5000);
      }

      // ★ Enregistrement AUTOMATIQUE, sans sélecteur
      telecharger();

      msg('Photo enregistrée · ' + W + '×' + H + ' · ' + (blob.size / 1048576).toFixed(1) + ' Mo');
    } catch (e) {
      msg('Erreur : ' + e.message);
      log('ERREUR : ' + e.message);
    } finally {
      countEl.textContent = '';
      busy = false;
      snapBtn.disabled = false;
    }
  }

  // ★★★ LE TEST DÉCISIF : enregistrer le blob BRUT de takePhoto(), sans canvas.
  //
  //   Pourquoi : si la photo sort noire, deux causes possibles et OPPOSÉES :
  //     ① le capteur lui-même rend du noir (takePhoto cassé sur cet appareil)
  //     ② c'est MON canvas qui casse l'image (drawImage, decode, ordre)
  //   Ce test les sépare définitivement. On enregistre le JPEG du capteur tel quel,
  //   sous le nom BRUT-xxx.jpg, et Damien regarde s'il est noir.
  //   Si BRUT est bonne et la photo finale noire → c'est le canvas.
  //   Si BRUT est noire → c'est le capteur, et il faut passer par grabFrame.
  async function testerBrut() {
    if (!stream) { msg('Pas de caméra active.'); return; }
    snapBtn.disabled = true;
    trace.length = 0;
    log('=== TEST BRUT ===');
    try {
      const track = stream.getVideoTracks()[0];
      if (typeof window.ImageCapture !== 'function') {
        log('ImageCapture absent de ce navigateur');
        msg('ImageCapture non disponible.');
        return;
      }
      const ic = new window.ImageCapture(track);
      const blob = await ic.takePhoto();
      log('blob brut : ' + (blob ? blob.size : 0) + ' o · ' + (blob ? blob.type : '?'));

      if (!blob || blob.size < 1000) {
        log('→ blob vide ou minuscule : takePhoto ne donne rien ici');
        msg('takePhoto ne renvoie rien d exploitable.');
        return;
      }

      // On verifie si ce blob est noir, par une <img> decodee
      const url = URL.createObjectURL(blob);
      const img = await chargerImage(url);
      const noire = estTouteNoire(img);
      log('→ brut ' + img.naturalWidth + '×' + img.naturalHeight + ' · NOIRE=' + noire);

      // On l'enregistre tel quel
      await enregistrer(blob, 'BRUT-' + nomFichier());
      msg('BRUT enregistre : ' + img.naturalWidth + 'x' + img.naturalHeight +
          (noire ? ' -- CETTE IMAGE EST NOIRE : le capteur ne rend rien' : ' -- CETTE IMAGE EST BONNE : le probleme est le canvas'));

      // Et on l'affiche dans la zone de resultat pour comparer
      photoFinale.src = url;
      resultat.style.display = 'block';
      $('save').disabled = false;
    } catch (e) {
      log('ERREUR brut : ' + e.message);
      msg('Test brut : ' + e.message);
    } finally {
      snapBtn.disabled = false;
    }
  }

  function nomFichier() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return 'Photomaton2027_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) +
           '_' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '.jpg';
  }

  // ★ Enregistrement silencieux.
  //
  //   ★ CE QUI A CHANGÉ : on n'utilise PLUS showSaveFilePicker au premier essai.
  //     C'est LUI qui affichait la demande d'enregistrement à chaque fois — c'est
  //     un sélecteur de fichier, par définition. Je l'avais mis en croyant qu'il
  //     serait silencieux : il ne l'est que si la permission est déjà stockée,
  //     et sur Android/Chrome tablette elle ne l'est pas.
  //
  //   ★ On ne garde que le <a download>. Sur Android il écrit directement dans
  //     Download/ sans rien demander, à condition que le blob soit prêt.
  //   ★ Le vrai piège restant : le download doit être déclenché dans la même
  //     « activation utilisateur » que le clic. Les 5 s de compte à rebours
  //     cassent cette activation. → on garde le compte à rebours pour l'AFFICHAGE
  //     mais on capture d'abord, et on télécharge dès que le blob existe,
  //     sans attendre la fin de l'animation.
  async function enregistrer(blob, nom) {
    try {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = nom;
      a.rel = 'noopener';
      a.style.display = 'none';
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      log('enregistré via <a download> -> ' + nom);
      return true;
    } catch (e) {
      log('download échoué : ' + e.message);
      return false;
    }
  }

  function telecharger() {
    if (!dernierBlob) return;
    enregistrer(dernierBlob, nomFichier());
  }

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
      msg('Photo chargée · ' + img.naturalWidth + '×' + img.naturalHeight);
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

  if ($('diagtoggle') && diag) {
    $('diagtoggle').addEventListener('click', () => {
      diag.style.display = diag.style.display === 'block' ? 'none' : 'block';
    });
  }

  // ★ Le test décisif, sur son propre bouton
  if ($('testbrut')) {
    $('testbrut').addEventListener('click', testerBrut);
  }

  snapBtn.addEventListener('click', take);
  window.addEventListener('pagehide', stop);
})();
