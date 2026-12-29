FROM mcr.microsoft.com/playwright:v1.63.0-noble

WORKDIR /app

# Copy package manifests first for better Docker layer caching
COPY package*.json ./
RUN npm ci --omit=dev

# Copy application source
COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000

EXPOSE 3000

CMD ["npm", "start"]
