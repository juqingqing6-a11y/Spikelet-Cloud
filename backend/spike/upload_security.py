"""Validate image uploads before they become persistent analysis inputs.

Validation never rewrites accepted bytes: detector input equivalence is retained.
Transport/body limits must additionally be enforced by the reverse proxy.
"""
from pathlib import Path
from functools import wraps
import warnings

from django.conf import settings
from django.http import JsonResponse
from PIL import Image, UnidentifiedImageError


FORMATS = {
    '.jpg': 'JPEG', '.jpeg': 'JPEG', '.png': 'PNG', '.bmp': 'BMP',
    '.tif': 'TIFF', '.tiff': 'TIFF', '.webp': 'WEBP',
}
ACTIVE_SUFFIXES = {'.php', '.phtml', '.php3', '.php4', '.php5', '.jsp',
                   '.jspx', '.asp', '.aspx', '.html', '.htm', '.svg',
                   '.js', '.py', '.sh', '.exe', '.cgi'}


class UploadRejected(ValueError):
    def __init__(self, message, status=400):
        self.status = status
        super().__init__(message)


def administrator_required(view):
    """Use this application's business session, not Django's separate auth user."""
    @wraps(view)
    def guarded(request, *args, **kwargs):
        info = request.session.get('user_info')
        if not isinstance(info, dict) or not info.get('user'):
            return JsonResponse({'error': 'Authentication required.'}, status=401)
        if str(info.get('role')) != '0':
            return JsonResponse({'error': 'Administrator permission required.'}, status=403)
        return view(request, *args, **kwargs)
    return guarded


def validate_images(images, *, single=False):
    """Reject the entire selection before any task or output directory exists."""
    count_limit = 1 if single else getattr(settings, 'RGPAS_MAX_UPLOAD_FILES', 50)
    if not images or len(images) > count_limit:
        raise UploadRejected('Select between 1 and %s images.' % count_limit)
    size_limit = getattr(settings, 'RGPAS_MAX_IMAGE_BYTES', 32 * 1024 * 1024)
    total_limit = getattr(settings, 'RGPAS_MAX_BATCH_BYTES', 512 * 1024 * 1024)
    pixel_limit = getattr(settings, 'RGPAS_MAX_IMAGE_PIXELS', 32_000_000)
    total = 0
    for uploaded in images:
        name = str(uploaded.name)
        suffix = Path(name).suffix.lower()
        if (not name or len(name) > 240 or name.startswith('.')
                or name != name.strip() or any(c in name for c in '/\\:')
                or any(ord(c) < 32 or ord(c) == 127 for c in name)
                or suffix not in FORMATS
                or any(s.lower() in ACTIVE_SUFFIXES for s in Path(name).suffixes[:-1])):
            raise UploadRejected('Only supported image filenames are accepted.')
        if not uploaded.size or uploaded.size > size_limit:
            raise UploadRejected('An image exceeds the allowed size or is empty.', 413)
        total += uploaded.size
        if total > total_limit:
            raise UploadRejected('The image selection exceeds the allowed total size.', 413)
        try:
            uploaded.seek(0)
            with warnings.catch_warnings():
                warnings.simplefilter('error', Image.DecompressionBombWarning)
                with Image.open(uploaded, formats=list(set(FORMATS.values()))) as image:
                    if (image.format != FORMATS[suffix] or image.width * image.height > pixel_limit
                            or max(image.size) > 16384 or getattr(image, 'n_frames', 1) != 1):
                        raise UploadRejected('Image type, dimensions or frame count is invalid.')
                    image.verify()
                uploaded.seek(0)
                with Image.open(uploaded, formats=[FORMATS[suffix]]) as image:
                    image.load()
        except UploadRejected:
            raise
        except (UnidentifiedImageError, OSError, ValueError, SyntaxError,
                Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
            raise UploadRejected('The uploaded file is not a valid supported image.') from exc
        finally:
            uploaded.seek(0)
