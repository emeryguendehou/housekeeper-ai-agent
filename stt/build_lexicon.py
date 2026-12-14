#!/usr/bin/env python3
"""Fabrique stt/lexicon_fr.txt, la liste de mots français du filtre de plausibilité.

Source : la liste de mots du paquet Debian wfrench (version 1.2.7-2, licence
GPL-2+), lue depuis un fichier local (aucun réseau ici). Lancé par
stt/Dockerfile ; à la main :

    docker run --rm -v "$PWD/out:/out" debian:bookworm-slim bash -c \
      'apt-get update && apt-get install -y wfrench && cp /usr/share/dict/french /out/french.txt'
    python3 stt/build_lexicon.py out/french.txt stt/lexicon_fr.txt

Transformation : minuscules, « œ » en « oe », sans accents, lettres a-z
seulement, trois lettres au moins (les mots d'une ou deux lettres sont dans une
liste fermée du serveur), sans doublon, triée. Les mots composés (avec tiret ou
apostrophe) sont déjà couverts par leurs éléments au moment du contrôle.
"""

import re
import sys
import unicodedata

SOURCE_NOTE = (
    "# Liste de mots français pour le filtre de plausibilité de stt/server.py.\n"
    "# Source : paquet Debian wfrench 1.2.7-2 (/usr/share/dict/french), licence GPL-2+,\n"
    "# réduite par stt/build_lexicon.py : minuscules, sans accents,\n"
    "# lettres a-z, trois lettres au moins, sans doublon.\n"
)


def fold(word):
    word = word.lower().replace("œ", "oe").replace("æ", "ae")
    decomposed = unicodedata.normalize("NFD", word)
    return "".join(c for c in decomposed if unicodedata.category(c) != "Mn")


def main(source, target):
    words = set()

    with open(source, encoding="utf-8") as handle:
        for line in handle:
            word = fold(line.strip())

            if len(word) >= 3 and re.fullmatch(r"[a-z]+", word):
                words.add(word)

    with open(target, "w", encoding="utf-8", newline="\n") as out:
        out.write(SOURCE_NOTE)
        out.write("\n".join(sorted(words)))
        out.write("\n")

    print(f"{len(words)} mots écrits dans {target}")


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(sys.argv[1], sys.argv[2])
