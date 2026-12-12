FROM node:22-alpine

WORKDIR /usr/src/app

COPY package.json ./
COPY .actor ./.actor
COPY src ./src

ENV NODE_ENV=production

CMD ["node", "src/actor.mjs"]
