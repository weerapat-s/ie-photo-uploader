<?php

declare(strict_types=1);

namespace OCA\IEPhotoWatermark\Controller;

use OCA\IEPhotoWatermark\Service\DesktopCodeStore;
use OCA\IEPhotoWatermark\Service\DesktopSeenLog;
use OCA\IEPhotoWatermark\Service\UploadService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http\Attribute\AnonRateLimit;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\JSONResponse;
use OCP\IRequest;
use Psr\Log\LoggerInterface;

/** Endpoints for the IE-PHOTO Uploader desktop app. Auth = per-event code in X-IEPhoto-Code. */
final class DesktopController extends Controller {
    private const MAX_BYTES = 95 * 1024 * 1024;

    public function __construct(
        string $appName,
        IRequest $request,
        private UploadService $uploads,
        private DesktopCodeStore $codes,
        private DesktopSeenLog $seen,
        private LoggerInterface $logger,
    ) {
        parent::__construct($appName, $request);
    }

    /** Why the last codeRecord() call returned null; sent back so the app can explain it. */
    private string $denyReason = 'invalid_code';

    private function denied(): JSONResponse {
        return new JSONResponse(['error' => $this->denyReason], 401);
    }

    /** @return array<string,mixed>|null */
    private function codeRecord(): ?array {
        $value = trim((string)$this->request->getHeader('X-IEPhoto-Code'));
        // "" or "active" = centralized folder currently opened by Admin (no link/code pasting needed).
        if ($value === '' || strtolower($value) === 'active') {
            [$folder, $reason, $uid, $path] = $this->uploads->resolveActiveTargetFolder();
            if ($folder === null) {
                $this->denyReason = $reason;
                return null;
            }
            $name = $path === '/' ? 'หน้าหลัก (/)' : $folder->getName();
            return [
                'id' => substr(hash('sha256', 'active:' . $uid . ':' . $path), 0, 12),
                'label' => $name,
                'album' => $name,
                'expiresAt' => 0,
                'activeTarget' => true,
                'activePath' => $path,
                'activeFolder' => $folder,
            ];
        }
        // "share:TOKEN" = a Nextcloud public share link (/s/TOKEN) of a folder that already accepts uploads.
        if (str_starts_with($value, 'share:')) {
            $token = substr($value, 6);
            [$folder, $reason] = $this->uploads->desktopShareTarget($token);
            if ($folder === null) {
                $this->denyReason = $reason;
                return null;
            }
            $name = $folder->getName();
            return [
                'id' => substr(hash('sha256', 'share:' . $token), 0, 12),
                'label' => $name,
                'album' => $name,
                'expiresAt' => 0,
                'shareToken' => $token,
            ];
        }
        // "link:TOKEN" = the album's existing public upload link (?album=TOKEN) pasted into the app.
        if (str_starts_with($value, 'link:')) {
            $token = substr($value, 5);
            $album = $this->uploads->albumNameForUploadToken($token);
            if ($album === null) {
                return null;
            }
            return [
                'id' => substr(hash('sha256', 'link:' . $token), 0, 12),
                'label' => $album,
                'album' => $album,
                'expiresAt' => 0,
            ];
        }
        return $this->codes->verify($value);
    }

    #[PublicPage]
    #[NoCSRFRequired]
    #[AnonRateLimit(limit: 60, period: 300)]
    public function config(): JSONResponse {
        $record = $this->codeRecord();
        if ($record === null) {
            return $this->denied();
        }
        $album = (string)($record['album'] ?? '');
        if (!empty($record['activeTarget']) || isset($record['shareToken'])) {
            // Centralized active folder or any shared folder: the photographer picks black or white watermark.
            $sports = [
                ['name' => $album, 'colour' => 'black', 'label' => $album . ' · ลายน้ำดำ'],
                ['name' => $album, 'colour' => 'white', 'label' => $album . ' · ลายน้ำขาว'],
            ];
        } else {
            $sports = $album !== ''
                ? [['name' => $album, 'colour' => $this->uploads->colourForAlbum($album)]]
                : $this->uploads->desktopSports();
        }
        $logo = dirname(__DIR__, 2) . '/img/watermark.png';
        return new JSONResponse([
            'mode' => !empty($record['activeTarget']) ? 'active' : (isset($record['shareToken']) ? 'share' : 'code'),
            'targetId' => (string)$record['id'],
            'targetPath' => (string)($record['activePath'] ?? ''),
            'label' => $record['label'],
            'album' => $album,
            'expiresAt' => $record['expiresAt'],
            'positions' => $this->uploads->watermarkPositions(),
            'defaultPosition' => 'top-left',
            'sports' => $sports,
            'logoUrl' => '/custom_apps/iephoto_watermark/img/watermark.png',
            'logoSha256' => is_file($logo) ? hash_file('sha256', $logo) : '',
            'widthRatio' => 0.07,
            'marginRatio' => 0.02,
            'jpegQuality' => 96,
            'maxUploadMb' => 95,
        ]);
    }

    #[PublicPage]
    #[NoCSRFRequired]
    #[AnonRateLimit(limit: 3000, period: 300)]
    public function upload(): JSONResponse {
        $record = $this->codeRecord();
        if ($record === null) {
            return $this->denied();
        }
        $file = $this->request->getUploadedFile('photo');
        $err = is_array($file) ? ($file['error'] ?? UPLOAD_ERR_NO_FILE) : UPLOAD_ERR_NO_FILE;
        if ($err === UPLOAD_ERR_INI_SIZE || $err === UPLOAD_ERR_FORM_SIZE) {
            return new JSONResponse(['error' => 'ไฟล์ใหญ่เกิน 95MB'], 413);
        }
        if (!is_array($file) || $err !== UPLOAD_ERR_OK || !is_string($file['tmp_name'] ?? null)) {
            return new JSONResponse(['error' => 'ไม่พบไฟล์ที่อัปโหลด'], 422);
        }
        if ((int)($file['size'] ?? 0) > self::MAX_BYTES) {
            return new JSONResponse(['error' => 'ไฟล์ใหญ่เกิน 95MB'], 413);
        }
        $sha = strtolower((string)$this->request->getParam('sha256', ''));
        if (preg_match('/^[a-f0-9]{64}$/', $sha) !== 1) {
            return new JSONResponse(['error' => 'sha256 ไม่ถูกต้อง'], 422);
        }
        $codeId = (string)$record['id'];
        // If Admin switched the active folder mid-upload, stop the old batch so photos never spill into a new event.
        $expectedTargetId = trim((string)$this->request->getParam('targetId', ''));
        if (!empty($record['activeTarget']) && $expectedTargetId !== '' && $expectedTargetId !== $codeId) {
            $this->denyReason = 'active_changed';
            return $this->denied();
        }
        $album = (string)($record['album'] ?? '') !== '' ? (string)$record['album'] : (string)$this->request->getParam('sport', '');
        $shareFolder = $record['activeFolder'] ?? null;
        if ($shareFolder === null && isset($record['shareToken'])) {
            [$shareFolder, $reason] = $this->uploads->desktopShareTarget((string)$record['shareToken']);
            if ($shareFolder === null) {
                $this->denyReason = $reason;
                return $this->denied();
            }
        }
        try {
            return $this->seen->locked($codeId, $sha, function () use ($codeId, $sha, $file, $album, $shareFolder): JSONResponse {
                $existing = $this->seen->find($codeId, $sha);
                if ($existing !== null) {
                    return new JSONResponse(['name' => $existing, 'duplicate' => true]);
                }
                $stored = $this->uploads->storeDesktopUpload(
                    $file['tmp_name'],
                    (string)$this->request->getParam('originalName', (string)($file['name'] ?? 'photo.jpg')),
                    (string)$this->request->getParam('uploader', ''),
                    $album,
                    (string)$this->request->getParam('position', 'top-left'),
                    $shareFolder,
                );
                try {
                    $this->seen->remember($codeId, $sha, $stored['name']);
                } catch (\Throwable $e) {
                    $this->logger->warning('iephoto_watermark: could not record desktop upload', ['exception' => $e]);
                }
                return new JSONResponse(['name' => $stored['name'], 'folder' => $stored['folder'], 'duplicate' => false]);
            });
        } catch (\RuntimeException $e) {
            return new JSONResponse(['error' => $e->getMessage()], 422);
        } catch (\OCP\Files\InvalidPathException | \OCP\Files\NotPermittedException | \OCP\Files\NotFoundException | \OCP\Files\GenericFileException $e) {
            return new JSONResponse(['error' => 'บันทึกไฟล์ไม่สำเร็จ'], 422);
        } catch (\Throwable $e) {
            $this->logger->error('iephoto_watermark: desktop upload failed', ['exception' => $e]);
            return new JSONResponse(['error' => 'เซิร์ฟเวอร์ขัดข้อง'], 500);
        }
    }
}
