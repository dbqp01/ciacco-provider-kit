# Ciacco Provider Kit

Repositorio común para los sidecars comunitarios de Ciacco. No contiene lógica
de proveedores concretos ni entra en `ciacco-core`; es una dependencia MIT de
los repos externos.

La inspiración es la separación de Sonora: contrato de proveedor pequeño,
capacidades explícitas, autenticación aislada y un motor de audio que no sabe
de qué servicio viene la pista. No se copia código GPL/AGPL de Sonora.

## Módulos

- `runtime`: directorio privado de datos, `sidecar.json` atómico y resolución
  del directorio de plugins de Ciacco.
- `http`: errores tipados, JSON limitado, lectura de cuerpos y comparación de
  tokens Bearer.
- `range`: parser de `Range`/`Content-Range` y transformadores de streaming.
- `browser-login`: ventana temporal de Brave/Edge/Chrome con perfil aislado;
  captura cookies o tokens mediante CDP en loopback y limpia todo al terminar.
- `youtube`: cliente del bridge de YouTube Music, emparejamiento estricto de
  título/artista/duración y arranque perezoso del binario auxiliar en un puerto
  privado. Devuelve la procedencia real del audio para etiquetarla en la UI.

## Reglas de diseño

1. El proveedor declara solo capacidades que implementa.
2. Una muestra de 30 s nunca se presenta como canción completa; si el
   proveedor la marca como `sample`, se rechaza o se etiqueta explícitamente.
3. La sesión se abre en el navegador; las cookies/tokens manuales son el
   respaldo, no el onboarding.
4. Catálogo/importación y reproducción/descarga son operaciones separadas.
5. Cada motor frágil (librespot, DASH, Widevine, AMDL, YT) vive fuera de
   `ciacco-core` y se puede sustituir sin cambiar la UI.

Los repos de proveedores fijan el kit por tag de GitHub
(`github:dbqp01/ciacco-provider-kit#vX.Y.Z`). Los ejecutables empaquetados
incluyen la dependencia; `file:../ciacco-provider-kit` queda solo para
desarrollo local sin publicar.
