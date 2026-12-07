FROM node:22-slim

# ffmpeg generates tagged previews, waveforms and artwork.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .

# Database and uploads live here; mount a persistent disk at this path.
ENV DATA_DIR=/var/data
EXPOSE 3000
CMD ["npm", "start"]
