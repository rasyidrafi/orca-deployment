FROM node:24-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY server.mjs provision.mjs peers.mjs ./
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
