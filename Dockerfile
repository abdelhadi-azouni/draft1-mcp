FROM node:20-alpine
WORKDIR /app
COPY package*.json tsconfig.json ./
RUN npm ci
COPY src ./src
COPY manifest.json ./
RUN npm run build
ENTRYPOINT ["node", "dist/index.js"]
