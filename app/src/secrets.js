// P8 : clé Gemini lue depuis un secret Docker.
//
// GEMINI_API_KEY_FILE désigne le fichier monté par Docker
// (/run/secrets/gemini_api_key). Repli prévu : fichier absent, vide ou
// illisible, la variable GEMINI_API_KEY est utilisée comme avant.
// La clé n'est jamais journalisée ni copiée ailleurs.

import { readFileSync } from 'node:fs';

export function readGeminiKey(env = process.env, { logger = console } = {}) {
  const file = String(env.GEMINI_API_KEY_FILE || '').trim();

  if (file) {
    try {
      const key = readFileSync(file, 'utf8').trim();

      if (key) return { key, source: 'secret' };

      logger.warn('⚠️ Secret de la clé Gemini vide, repli sur la variable d\'environnement.');
    } catch (error) {
      // Seulement le code d'erreur, jamais le contenu.
      logger.warn(
        `⚠️ Secret de la clé Gemini illisible (${error.code ?? error.name}), ` +
        'repli sur la variable d\'environnement.'
      );
    }
  }

  return { key: String(env.GEMINI_API_KEY || '').trim(), source: 'environment' };
}
