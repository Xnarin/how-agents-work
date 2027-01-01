import asyncio
import io
from fastapi import UploadFile

def test_closing_upload_releases_file():
    stream = io.BytesIO(b"content")
    upload = UploadFile(stream, filename="sample.txt")
    asyncio.run(upload.close())
    assert stream.closed
