<?php

declare(strict_types=1);

namespace App\Controller;

use App\Domain\Order;
use App\Http\Attributes\Route;
use App\Http\Request;
use App\Http\Response;
use App\Service\NotFoundException;
use App\Service\OrderService;

/**
 * 订单相关的 HTTP 入口。
 */
#[Route('/orders')]
final class OrderController
{
    public function __construct(private readonly OrderService $orders)
    {
    }

    #[Route('', 'GET')]
    public function index(Request $request): Response
    {
        $orders = $this->orders->all();

        ob_start();
        $title = '订单列表';
        $filter = $request->query('status', 'all');
        require dirname(__DIR__, 2) . '/templates/orders.php';

        return Response::html((string) ob_get_clean());
    }

    #[Route('/pending', 'GET')]
    public function pending(Request $request): Response
    {
        $orders = $this->orders->pending();

        ob_start();
        $title = '待支付订单';
        $filter = 'pending';
        require dirname(__DIR__, 2) . '/templates/orders.php';

        return Response::html((string) ob_get_clean());
    }

    #[Route('/{number}', 'GET')]
    public function show(Request $request, string $number): Response
    {
        try {
            $order = $this->orders->find($number);
        } catch (NotFoundException) {
            return Response::html('<h1>订单不存在</h1>', 404);
        }

        ob_start();
        $title = '订单详情 ' . $order->displayNumber();
        require dirname(__DIR__, 2) . '/templates/order.php';

        return Response::html((string) ob_get_clean());
    }

    #[Route('/{number}/pay', 'POST')]
    public function pay(Request $request, string $number): Response
    {
        $order = $this->orders->pay($number);

        return Response::redirect('/orders/' . $order->number());
    }
}
