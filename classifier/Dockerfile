
FROM python:3.11-slim

WORKDIR /app

ENV PYTHONUNBUFFERED=1
ENV HF_HOME=/models/huggingface

RUN python -m pip install --no-cache-dir \
    "laya>=0.5,<0.6"

# Utilisateur sans privilèges ; compose peut en imposer un autre.
USER 1000:1000
CMD ["sleep", "infinity"]
