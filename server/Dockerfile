FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends bash && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server.py sessions.py ./
USER 65534:65534
ENV MENTOR_BIND=0.0.0.0
EXPOSE 8080
CMD ["python3","server.py"]

