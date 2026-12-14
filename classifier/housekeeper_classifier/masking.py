"""Masquage déterministe de données personnelles dans le texte d'un message (100 % local, sans réseau).

Utilisé à l'entraînement ET à l'inférence (clé facultative `"masking": {"terms_file": ...}` de
`config/classifier.json`) pour que le classificateur voie exactement la même chose dans les deux cas.

Remplacements :
  adresses électroniques        -> <EMAIL>
  liens                         -> <LIEN>
  numéros de téléphone          -> <TEL>
  termes du fichier de termes   -> le marqueur de leur ligne (par ex. <PRENOM>, <LIEU>, <PERSONNE>)

Fichier de termes : une entrée par ligne, `MARQUEUR<TAB>terme` (marqueur de la forme `<MAJUSCULES>`) ;
les lignes vides et celles qui commencent par `#` sont ignorées. Le fichier est sensible : il ne doit
être recopié ni dans un rapport, ni dans un test, ni dans un message d'erreur (les erreurs ne citent que
des numéros de ligne).

Règles de recherche des termes :
  - insensible à la casse et aux accents (même longueur de texte avant/après pliage) ;
  - limites de mot : « Alex » ne masque pas « Alexx » ;
  - les séparateurs d'un terme (espace, tiret, apostrophe droite ou courbe) sont interchangeables et
    facultatifs : « Saint-Ouen-l'Aumône » reconnaît aussi « saint ouen l aumone » et « saint ouen laumone » ;
  - termes les plus longs d'abord ; une seule passe sur le texte d'origine (un marqueur déjà posé n'est
    jamais ré-analysé) ; en cas de chevauchement, l'e-mail l'emporte sur le lien, le lien sur le
    téléphone, le téléphone sur les termes, puis le terme le plus long.

Les motifs e-mail, lien et téléphone sont ceux de `realdata/pseudo.py` (copiés : ce paquet ne dépend pas
de `realdata`, absent de l'image du service).
"""

from __future__ import annotations

import hashlib
import re
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Sequence, Tuple, Union

EMAIL_RE = re.compile(r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+", re.UNICODE)
URL_RE = re.compile(r"(?:https?://|www\.)[^\s<>\"]+|\b[\w-]+\.(?:com|fr|net|org|io|be|ch|ly|gl|me|app|link)/[^\s<>\"]*", re.I)
PHONE_RE = re.compile(
    r"(?<![\w+])(?:(?:\+|00)\d{1,3}[\s.\-]?(?:\(0\)[\s.\-]?)?\d(?:[\s.\-]?\d{2}){3,5}\d?"
    r"|0[1-9](?:[\s.\-]?\d{2}){4})(?!\w)"
)

EMAIL_MARKER = "<EMAIL>"
URL_MARKER = "<LIEN>"
PHONE_MARKER = "<TEL>"
MARKER_RE = re.compile(r"<[A-Z][A-Z0-9_]{1,29}>")
_SEPARATORS = r"[\s'’\-]"
MIN_TERM_CHARS = 2


def fold(text: str) -> str:
    """Minuscules sans accents, MÊME LONGUEUR que l'entrée (les positions restent valables)."""
    out = []
    for c in text:
        f = "".join(x for x in unicodedata.normalize("NFD", c.lower()) if not unicodedata.combining(x))
        out.append(f[0] if len(f) >= 1 else c)
    return "".join(out)


@dataclass(frozen=True)
class Term:
    marker: str
    folded: str
    regex: "re.Pattern[str]"


def _compile(folded: str) -> "re.Pattern[str]":
    tokens = [t for t in re.split(_SEPARATORS + "+", folded) if t]
    body = (_SEPARATORS + "*").join(re.escape(t) for t in tokens)
    return re.compile(rf"(?<!\w){body}(?!\w)")


def load_terms(path: Union[str, Path]) -> List[Term]:
    """Lit le fichier de termes. Les erreurs ne citent que des numéros de ligne, jamais un terme."""
    p = Path(path)
    seen: Dict[str, str] = {}
    terms: List[Term] = []
    with open(p, encoding="utf-8-sig") as f:
        for n, raw in enumerate(f, 1):
            line = raw.rstrip("\r\n")
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            if "\t" not in line:
                raise ValueError(f"fichier de termes, ligne {n} : format attendu MARQUEUR<TAB>terme")
            marker, term = (x.strip() for x in line.split("\t", 1))
            if not MARKER_RE.fullmatch(marker):
                raise ValueError(f"fichier de termes, ligne {n} : marqueur invalide (forme attendue <MAJUSCULES>)")
            folded = fold(term)
            if len(re.sub(_SEPARATORS, "", folded)) < MIN_TERM_CHARS:
                raise ValueError(f"fichier de termes, ligne {n} : terme trop court")
            key = " ".join(re.split(_SEPARATORS + "+", folded))
            if key in seen and seen[key] != marker:
                raise ValueError(f"fichier de termes, ligne {n} : terme déjà associé à un autre marqueur")
            if key in seen:
                continue
            seen[key] = marker
            terms.append(Term(marker, folded, _compile(folded)))
    if not terms:
        raise ValueError("fichier de termes vide : aucun terme à masquer")
    terms.sort(key=lambda t: (-len(t.folded), t.marker, t.folded))
    return terms


def terms_fingerprint(terms: Sequence[Term]) -> str:
    """Empreinte sha256 (12 premiers hex) de la liste : permet de comparer deux fichiers sans les montrer."""
    h = hashlib.sha256()
    for m, f in sorted((t.marker, t.folded) for t in terms):
        h.update(f"{m}\t{f}\n".encode("utf-8"))
    return h.hexdigest()[:12]


def mask_counted(text: str, terms: Iterable[Term]) -> Tuple[str, Dict[str, int]]:
    """Texte masqué et nombre de remplacements par marqueur."""
    if not text:
        return text, {}
    folded = fold(text)
    taken: List[Tuple[int, int, str]] = []

    def free(a: int, b: int) -> bool:
        return all(b <= s or a >= e for s, e, _ in taken)

    for regex, marker, source in ((EMAIL_RE, EMAIL_MARKER, text), (URL_RE, URL_MARKER, text),
                                  (PHONE_RE, PHONE_MARKER, text)):
        for m in regex.finditer(source):
            a, b = m.span()
            if a < b and free(a, b):
                taken.append((a, b, marker))
    for t in terms:
        for m in t.regex.finditer(folded):
            a, b = m.span()
            if a < b and free(a, b):
                taken.append((a, b, t.marker))
    if not taken:
        return text, {}
    counts: Dict[str, int] = {}
    out = text
    for a, b, marker in sorted(taken, reverse=True):
        out = out[:a] + marker + out[b:]
        counts[marker] = counts.get(marker, 0) + 1
    return out, counts


def mask(text: str, terms: Iterable[Term]) -> str:
    return mask_counted(text, terms)[0]
