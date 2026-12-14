FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./

RUN npm ci --omit=dev

COPY src ./src
# L'agent ne tourne pas en root : le code doit rester lisible quels que soient
# les droits des fichiers du PC.
RUN chmod -R a+rX /app/src /app/package.json

ENV NODE_ENV=production
ENV TZ=Europe/Paris

# Utilisateur sans privilèges ; compose peut en imposer un autre.
USER 1000:1000
CMD ["npm", "start"]
