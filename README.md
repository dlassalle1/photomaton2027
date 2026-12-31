# Photomaton 2027

Page de prise de photo avec cadre néon 2027, pour Android.

**En ligne :** https://dlassalle1.github.io/photomaton2027/

## Ce que fait cette version

- **Résolution photo maximale** via `ImageCapture.takePhoto()` (doc Chrome : « highest
  available photographic camera resolution »), avec repli sur `grabFrame()` puis
  `drawImage()` si l ITER API manque.
- **Caméra arrière la plus résolue** choisie automatiquement : `enumerateDevices()`
  puis `getCapabilities()` sur chaque capteur, on garde le maximum de pixels.
- **Plein écran réel** sur Android : `100dvh`, `viewport-fit=cover`, `env(safe-area-inset-*)`.
- **Cadre 16:9 préservé** : la scène est le plus grand rectangle 16:9 qui rentre,
  et le rendu final est calculé sur la vraie taille capturée.
- **Aucune donnée ne sort** : tout se passe dans le navigateur, pas de serveur, pas de quota.

## Utilisation

1. Ouvrir l URL sur le téléphone.
2. « Activer la caméra » et autoriser.
3. « Plein écran » (force le paysage pour que le cadre remplisse l écran).
4. « Prendre une photo » — 5 secondes de compte à rebours.
5. La photo se télécharge automatiquement.

Si la caméra refuse, **« Importer une photo »** fonctionne toujours : la composition
reste locale.

## Pourquoi GitHub Pages

Depuis un fichier local (`file://`), les navigateurs bloquent `getUserMedia()`.
Une page servie en **HTTPS** débloque la caméra. GitHub Pages fournit le HTTPS
gratuitement.
