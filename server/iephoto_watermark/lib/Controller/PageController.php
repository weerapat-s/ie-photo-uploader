<?php

declare(strict_types=1);

namespace OCA\IEPhotoWatermark\Controller;

use OCA\IEPhotoWatermark\AppInfo\Application;
use OCA\IEPhotoWatermark\Service\UploadService;
use OCP\AppFramework\Controller;
use OCP\AppFramework\Http;
use OCP\AppFramework\Http\Attribute\NoAdminRequired;
use OCP\AppFramework\Http\Attribute\NoCSRFRequired;
use OCP\AppFramework\Http\Attribute\PublicPage;
use OCP\AppFramework\Http\ContentSecurityPolicy;
use OCP\AppFramework\Http\DataDisplayResponse;
use OCP\AppFramework\Http\TemplateResponse;
use OCP\IGroupManager;
use OCP\IRequest;
use OCP\IURLGenerator;
use OCP\IUserSession;
use OCP\Util;

final class PageController extends Controller {
    public function __construct(
        string $appName,
        IRequest $request,
        private IURLGenerator $urlGenerator,
        private IUserSession $userSession,
        private IGroupManager $groupManager,
        private UploadService $service,
    ) {
        parent::__construct($appName, $request);
    }

    // Public so photographers without a Nextcloud account can reach the upload form.
    // The destination folder comes from admin config, never from the visitor's session.
    #[PublicPage]
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function index(): TemplateResponse {
        $user = $this->userSession->getUser();
        $isAdmin = $user !== null && $this->groupManager->isAdmin($user->getUID());
        $albumToken = (string)$this->request->getParam('album', '');
        $ipadUrl = $this->urlGenerator->linkToRoute(Application::APP_ID . '.page.uploader');
        if ($albumToken !== '') {
            $ipadUrl .= (str_contains($ipadUrl, '?') ? '&' : '?') . 'album=' . rawurlencode($albumToken);
        }
        return new TemplateResponse(Application::APP_ID, 'main', [
            'uploadUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.upload.upload'),
            'albumToken' => $albumToken,
            'sportsUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.upload.sports'),
            'destination' => $this->service->destinationLabel(),
            'configured' => $this->service->isConfigured(),
            'ipadUploaderUrl' => $ipadUrl,
            'adminUrl' => $isAdmin
                ? $this->urlGenerator->linkToRoute(Application::APP_ID . '.admin.index')
                : '',
        ], TemplateResponse::RENDER_AS_PUBLIC);
    }

    /**
     * Client-side watermarking PWA for iPad, mobile, and browsers without installing a desktop binary.
     * Talks to the exact same /desktop/config and /desktop/upload endpoints as the Python desktop app.
     */
    #[PublicPage]
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function uploader(): TemplateResponse {
        $user = $this->userSession->getUser();
        $isAdmin = $user !== null && $this->groupManager->isAdmin($user->getUID());

        $manifestUrl = $this->urlGenerator->linkToRoute(Application::APP_ID . '.page.uploaderManifest');
        $touchIcon = $this->urlGenerator->imagePath(Application::APP_ID, 'pwa-icon-180.png');
        Util::addHeader('link', ['rel' => 'manifest', 'href' => $manifestUrl]);
        Util::addHeader('link', ['rel' => 'apple-touch-icon', 'sizes' => '180x180', 'href' => $touchIcon]);
        Util::addHeader('meta', ['name' => 'apple-mobile-web-app-capable', 'content' => 'yes']);
        Util::addHeader('meta', ['name' => 'mobile-web-app-capable', 'content' => 'yes']);
        Util::addHeader('meta', ['name' => 'apple-mobile-web-app-status-bar-style', 'content' => 'default']);
        Util::addHeader('meta', ['name' => 'apple-mobile-web-app-title', 'content' => 'IE-PHOTO']);
        Util::addHeader('meta', ['name' => 'theme-color', 'content' => '#fcf8f5']);
        Util::addHeader('meta', [
            'name' => 'description',
            'content' => 'ใส่ลายน้ำ IE-PHOTO บน iPad หรือเบราว์เซอร์ของคุณ แล้วอัปโหลดขึ้นคลังภาพโดยไม่ทำให้เซิร์ฟเวอร์ช้า',
        ]);

        $initialCredential = trim((string)$this->request->getParam('code', ''));
        if ($initialCredential === '') {
            $share = trim((string)$this->request->getParam('share', ''));
            $album = trim((string)$this->request->getParam('album', ''));
            if ($share !== '') {
                $initialCredential = str_contains($share, '://') ? $share : ('https://nextcloud.ienas.site/s/' . $share);
            } elseif ($album !== '') {
                $initialCredential = '?album=' . $album;
            }
        }

        $response = new TemplateResponse(Application::APP_ID, 'uploader', [
            'configUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.desktop.config'),
            'uploadUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.desktop.upload'),
            'watermarkUrl' => $this->urlGenerator->imagePath(Application::APP_ID, 'watermark.png'),
            'iconUrl' => $touchIcon,
            'classicUploadUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.page.index'),
            'galleryUrl' => $this->urlGenerator->linkToRoute(Application::APP_ID . '.gallery.index'),
            'adminUrl' => $isAdmin
                ? $this->urlGenerator->linkToRoute(Application::APP_ID . '.admin.index')
                : '',
            'initialCredential' => $initialCredential,
        ], TemplateResponse::RENDER_AS_PUBLIC);

        if (class_exists(ContentSecurityPolicy::class)) {
            $csp = new ContentSecurityPolicy();
            $csp->addAllowedImageDomain('blob:');
            $csp->addAllowedImageDomain('data:');
            $response->setContentSecurityPolicy($csp);
        }

        return $response;
    }

    #[PublicPage]
    #[NoAdminRequired]
    #[NoCSRFRequired]
    public function uploaderManifest(): DataDisplayResponse {
        $startUrl = $this->urlGenerator->linkToRoute(Application::APP_ID . '.page.uploader');
        $scopeUrl = $this->urlGenerator->linkToRoute(Application::APP_ID . '.page.index');
        $manifest = [
            'name' => 'IE-PHOTO Uploader',
            'short_name' => 'IE-PHOTO',
            'description' => 'ใส่ลายน้ำรูปบน iPad / เครื่องช่างภาพ แล้วอัปโหลดขึ้นคลังภาพ IE-PHOTO',
            'lang' => 'th',
            'start_url' => $startUrl,
            'scope' => $scopeUrl,
            'display' => 'standalone',
            'orientation' => 'any',
            'background_color' => '#fcf8f5',
            'theme_color' => '#fcf8f5',
            'icons' => [
                [
                    'src' => $this->urlGenerator->imagePath(Application::APP_ID, 'pwa-icon-180.png'),
                    'sizes' => '180x180',
                    'type' => 'image/png',
                ],
                [
                    'src' => $this->urlGenerator->imagePath(Application::APP_ID, 'pwa-icon-192.png'),
                    'sizes' => '192x192',
                    'type' => 'image/png',
                    'purpose' => 'any',
                ],
                [
                    'src' => $this->urlGenerator->imagePath(Application::APP_ID, 'pwa-icon-512.png'),
                    'sizes' => '512x512',
                    'type' => 'image/png',
                    'purpose' => 'any maskable',
                ],
            ],
        ];
        $json = (string)json_encode($manifest, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
        return new DataDisplayResponse($json, Http::STATUS_OK, [
            'Content-Type' => 'application/manifest+json; charset=utf-8',
            'Cache-Control' => 'public, max-age=3600',
        ]);
    }
}
