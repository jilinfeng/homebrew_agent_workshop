FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1 TOKENIZERS_PARALLELISM=false
RUN pip install --no-cache-dir numpy==2.5.3 onnxruntime==1.27.0 tokenizers==0.23.1 && install -d -m 0700 -o 1000 -g 1000 /run/memory-vectors
COPY server.py /opt/server.py
USER 1000:1000
ENTRYPOINT ["python", "-I", "/opt/server.py", "/model", "/run/memory-vectors/rank.sock"]
