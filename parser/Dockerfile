FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 HOME=/tmp OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1
RUN apt-get update && apt-get install -y --no-install-recommends libreoffice-impress fonts-noto-cjk libgl1 libglib2.0-0 && rm -rf /var/lib/apt/lists/*
COPY requirements.txt /opt/parser/
RUN pip install --no-cache-dir -r /opt/parser/requirements.txt && python -c 'from rapidocr import RapidOCR; RapidOCR()' && install -d -o 1000 -g 1000 -m 0700 /run/parser
WORKDIR /opt/parser
COPY parse.py server.py ./
USER 1000:1000
ENTRYPOINT ["python", "-I", "server.py"]
