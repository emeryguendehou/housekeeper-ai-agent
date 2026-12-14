# Housekeeper STT : reconnaissance vocale locale (whisper.cpp, modèle quantifié).
#
# La construction télécharge le code source de whisper.cpp (version et empreinte
# épinglées), le modèle de reconnaissance et le modèle de détection de voix Silero
# (révisions et empreintes épinglées) ; l'exécution n'a aucun accès réseau (voir
# compose.yaml : réseau interne seulement). Rien de ceci n'est dans l'image de
# l'agent.
#
# Modèle de reconnaissance : STT_MODEL_NAME=small-q5_1 (défaut, production) ou
# medium-q5_0 (évaluation : docker build --build-arg STT_MODEL_NAME=medium-q5_0).

# ---- Étape 1 : compilation de whisper-cli et téléchargement des modèles ----
FROM debian:bookworm-slim AS build

RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

ARG WHISPER_VERSION=v1.9.6
ARG WHISPER_SHA256=7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445
ARG MODEL_REVISION=5359861c739e955e79d9a303bcbc70fb988958b1
ARG STT_MODEL_NAME=small-q5_1
ARG MODEL_SMALL_SHA256=ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb
ARG MODEL_MEDIUM_SHA256=19fea4b380c3a618ec4723c3eef2eb785ffba0d0538cf43f8f235e7b3b34220f
ARG VAD_REVISION=9ffd54a1e1ee413ddf265af9913beaf518d1639b
ARG VAD_SHA256=2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987

WORKDIR /src

RUN curl -fsSL -o whisper.tar.gz \
      "https://github.com/ggml-org/whisper.cpp/archive/refs/tags/${WHISPER_VERSION}.tar.gz" \
 && echo "${WHISPER_SHA256}  whisper.tar.gz" | sha256sum -c - \
 && mkdir whisper && tar xzf whisper.tar.gz -C whisper --strip-components=1

# Processeur seul (aucun GPU), sans instruction propre à la machine de construction.
RUN cd whisper \
 && cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
      -DGGML_NATIVE=OFF -DGGML_AVX=ON -DGGML_AVX2=ON -DGGML_FMA=ON -DGGML_F16C=ON \
      -DGGML_CUDA=OFF -DGGML_VULKAN=OFF -DGGML_OPENCL=OFF \
      -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build build -j4 --config Release --target whisper-cli \
 && strip build/bin/whisper-cli

# Modèle de reconnaissance (small q5_1 ou medium q5_0), empreinte vérifiée.
RUN case "${STT_MODEL_NAME}" in \
      small-q5_1)  MODEL_SHA256="${MODEL_SMALL_SHA256}"  ;; \
      medium-q5_0) MODEL_SHA256="${MODEL_MEDIUM_SHA256}" ;; \
      *) echo "STT_MODEL_NAME inconnu : ${STT_MODEL_NAME}" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /src/model.bin \
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/${MODEL_REVISION}/ggml-${STT_MODEL_NAME}.bin" \
 && echo "${MODEL_SHA256}  /src/model.bin" | sha256sum -c -

# Détection de voix Silero v6.2.0 au format ggml (885 Ko), empreinte vérifiée.
RUN curl -fsSL -o /src/vad.bin \
      "https://huggingface.co/ggml-org/whisper-vad/resolve/${VAD_REVISION}/ggml-silero-v6.2.0.bin" \
 && echo "${VAD_SHA256}  /src/vad.bin" | sha256sum -c -

# Liste de mots français (paquet Debian wfrench, GPL-2+), fabriquée à la
# construction : elle n'est pas redistribuée dans le dépôt.
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3 wfrench \
 && rm -rf /var/lib/apt/lists/*
COPY build_lexicon.py /src/
RUN python3 /src/build_lexicon.py /usr/share/dict/french /src/lexicon_fr.txt

# ---- Étape 2 : image d'exécution ----
FROM debian:bookworm-slim

ARG STT_MODEL_NAME=small-q5_1

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg python3 libgomp1 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin stt

COPY --from=build /src/whisper/build/bin/whisper-cli /opt/stt/whisper-cli
COPY --from=build /src/model.bin /opt/stt/model.bin
COPY --from=build /src/vad.bin /opt/stt/vad.bin
COPY server.py /opt/stt/server.py
# Filtre de plausibilité lexicale : dictionnaire français local et vocabulaire
# du foyer (aucun réseau).
COPY --from=build /src/lexicon_fr.txt /opt/stt/
COPY lexicon_extra.txt /opt/stt/

ENV STT_PORT=8080 \
    STT_MODEL=/opt/stt/model.bin \
    STT_MODEL_LABEL=${STT_MODEL_NAME} \
    STT_VAD_MODEL=/opt/stt/vad.bin \
    WHISPER_BIN=/opt/stt/whisper-cli \
    FFMPEG_BIN=/usr/bin/ffmpeg \
    STT_THREADS=4 \
    STT_LANGUAGE=fr \
    STT_MAX_SECONDS=65 \
    STT_MAX_QUEUE=2 \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

USER stt
EXPOSE 8080

CMD ["python3", "/opt/stt/server.py"]
