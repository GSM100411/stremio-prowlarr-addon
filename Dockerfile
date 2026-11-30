FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --only=production

COPY dist ./dist
COPY public ./public

ENV PORT=10000
ENV NODE_ENV=production

EXPOSE 10000

CMD ["node", "dist/index.js"]