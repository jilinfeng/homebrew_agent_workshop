FROM python:3.13-slim
ENV PYTHONDONTWRITEBYTECODE=1 OPENBLAS_NUM_THREADS=1 TOKENIZERS_PARALLELISM=false
COPY requirements.txt /opt/requirements.txt
RUN pip install --no-cache-dir -r /opt/requirements.txt && install -d -m 0700 -o 1000 -g 1000 /run/memory-nli
COPY predict.py /opt/predict.py
USER 1000:1000
ENTRYPOINT ["python", "-I", "/opt/predict.py", "/model", "--socket", "/run/memory-nli/check.sock"]
