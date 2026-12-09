<?php

declare(strict_types=1);

namespace App\Controller;

use App\Http\Attributes\Route;
use App\Http\Request;
use App\Http\Response;
use App\Service\OrderService;

/**
 * 首页：展示订单统计。
 */
#[Route('/')]
final class HomeController
{
    public function __construct(private readonly OrderService $orders)
    {
    }

    #[Route('/', 'GET')]
    public function index(Request $request): Response
    {
        $orders = $this->orders->all();
        $revenue = $this->orders->revenue();

        ob_start();
        $title = '订单大盘';
        require dirname(__DIR__, 2) . '/templates/home.php';

        return Response::html((string) ob_get_clean());
    }
}
