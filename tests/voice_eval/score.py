#!/usr/bin/env python3
"""Calcule le taux d'erreur de mots (WER), les hallucinations, la latence et la
mémoire à partir de la sortie JSON de eval_stt.py.

Usage : score.py résultat.json [autre.json ...] [--detail]

Les textes comparés sont ceux de voix de synthèse (aucune voix réelle).
Un vocal rejeté par le post-filtre compte comme un texte vide (suppression
complète) dans le WER « effectif » ; si le conteneur d'essai a exposé le texte
brut (STT_EXPOSE_RAW=1), le WER « brut » est calculé sur ce texte.
"""

import json
import re
import statistics
import sys
import unicodedata


def words(text):
    decomposed = unicodedata.normalize("NFC", (text or "").lower())
    decomposed = re.sub(r"[’'`\-]", " ", decomposed)
    return re.findall(r"[0-9a-zàâäçéèêëîïôöùûüÿœæ]+", decomposed)


def edit_distance(ref, hyp):
    previous = list(range(len(hyp) + 1))

    for i, r in enumerate(ref, start=1):
        current = [i]

        for j, h in enumerate(hyp, start=1):
            current.append(min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + (r != h)))

        previous = current

    return previous[-1]


def wer(reference, hypothesis):
    ref, hyp = words(reference), words(hypothesis)
    return edit_distance(ref, hyp), len(ref)


def percentile(values, q):
    if not values:
        return None

    ordered = sorted(values)
    index = min(len(ordered) - 1, int(round(q * (len(ordered) - 1))))
    return ordered[index]


def summarize(path, detail=False):
    data = json.load(open(path, encoding="utf-8"))
    results = data["results"]
    speech = [r for r in results if r["kind"] == "speech"]
    noise = [r for r in results if r["kind"] == "noise"]
    out = []

    def accepted_text(r):
        body = r["body"]
        return body.get("text", "") if r["status"] == 200 and body.get("ok") else ""

    def raw_text(r):
        body = r["body"]
        return body.get("raw_text") if "raw_text" in body else None

    def group(name, items):
        edits = total = exact = rejected = 0
        raw_edits = raw_total = 0
        has_raw = all(raw_text(r) is not None for r in items) and items

        for r in items:
            e, n = wer(r["reference"], accepted_text(r))
            edits += e
            total += n
            exact += e == 0
            rejected += bool(r["body"].get("rejected")) or not accepted_text(r)

            if has_raw:
                re_, rn = wer(r["reference"], raw_text(r))
                raw_edits += re_
                raw_total += rn

        line = (f"  {name:<22} n={len(items):>3}  WER effectif {100 * edits / total:5.1f} %"
                f"  phrases exactes {exact:>2}/{len(items)}  rejetées ou vides {rejected}")

        if has_raw:
            line += f"  WER brut {100 * raw_edits / raw_total:5.1f} %"

        out.append(line)

    out.append(f"== {path}")
    out.append(f"env : {json.dumps(data.get('env', {}), ensure_ascii=False)}")
    out.append("Parole")
    group("toutes", speech)

    for label, test in (
        ("hortense propre", lambda r: r["source"] == "windows-hortense" and r["file"].endswith("_clean.ogg")),
        ("hortense bruitée", lambda r: r["source"] == "windows-hortense" and r["file"].endswith("_noisy.ogg")),
        ("espeak-ng", lambda r: r["source"] == "espeak-ng"),
    ):
        group(label, [r for r in speech if test(r)])

    out.append("Silence et bruit seul (la référence est vide)")
    accepted_noise = [r for r in noise if accepted_text(r)]
    raw_noise = [r for r in noise if raw_text(r)]
    out.append(f"  fichiers {len(noise)}  textes retenus (hallucinations) {len(accepted_noise)}"
               + (f"  textes bruts avant filtre {len(raw_noise)}" if any(raw_text(r) is not None for r in noise) else ""))

    for r in accepted_noise:
        out.append(f"    retenu : {r['file']} -> {accepted_text(r)!r}")

    for r in raw_noise:
        if r not in accepted_noise:
            out.append(f"    brut seulement : {r['file']} -> {raw_text(r)!r} (motif {r['body'].get('rejected')})")

    out.append("Latence (ms, requête complète)")

    def latency(name, items):
        values = [r["wall_ms"] for r in items]

        if values:
            out.append(f"  {name:<28} n={len(values):>3} médiane {statistics.median(values):>7.0f}"
                       f"  moyenne {statistics.mean(values):>7.0f}  p95 {percentile(values, 0.95):>7.0f}"
                       f"  max {max(values):>7.0f}")

    latency("parole", speech)
    latency("bruit et silence", noise)
    five = [r for r in speech if 4000 <= r["body"].get("audio_ms", 0) <= 6500]
    latency("parole de 4 à 6,5 s", five)
    long_ = [r for r in speech if r["body"].get("audio_ms", 0) > 6500]
    latency("parole de plus de 6,5 s", long_)
    durations = [r["body"].get("audio_ms", 0) / 1000 for r in speech]
    out.append(f"  durée de parole : médiane {statistics.median(durations):.1f} s, de {min(durations):.1f} à {max(durations):.1f} s")
    out.append(f"Mémoire : whisper-cli pic {data.get('whisper_peak_rss_mb')} Mo ; groupe de contrôle pic {data.get('cgroup_memory_peak_mb')} Mo")

    confident = [(r["body"].get("confidence"), wer(r["reference"], accepted_text(r))) for r in speech
                 if r["body"].get("confidence") is not None and accepted_text(r)]

    if confident:
        good = [c for c, (e, _) in confident if e == 0]
        bad = [c for c, (e, _) in confident if e > 0]
        out.append("Confiance (probabilité moyenne des jetons)")
        out.append(f"  phrases exactes n={len(good)} moyenne {statistics.mean(good):.3f}" if good else "  aucune phrase exacte")
        out.append(f"  phrases fautives n={len(bad)} moyenne {statistics.mean(bad):.3f}" if bad else "  aucune phrase fautive")

        for threshold in (0.5, 0.6, 0.7, 0.75, 0.8, 0.85, 0.9):
            below = [(c, e) for c, (e, _) in confident if c < threshold]
            wrong = sum(1 for _, e in below if e > 0)
            out.append(f"  seuil {threshold:.2f} : {len(below):>2} sous le seuil dont {wrong:>2} fautifs"
                       f" ; fautifs au-dessus {sum(1 for c, (e, _) in confident if c >= threshold and e > 0)}")

    if detail:
        out.append("Détail")
        for r in results:
            body = r["body"]
            out.append(f"  {r['file']:<28} {r['status']} {r['wall_ms']:>6} ms conf={body.get('confidence')} "
                       f"rej={body.get('rejected')} ref={r['reference']!r} hyp={accepted_text(r)!r}"
                       + (f" raw={raw_text(r)!r}" if raw_text(r) is not None else ""))

    return "\n".join(out)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    detail = "--detail" in sys.argv

    for path in args:
        print(summarize(path, detail))
        print()


if __name__ == "__main__":
    main()
