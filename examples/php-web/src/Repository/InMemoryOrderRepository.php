<?php

declare(strict_types=1);

namespace App\Repository;

use App\Domain\Order;
use App\Domain\OrderItem;
use App\Domain\OrderStatus;
use App\Support\Loggable;
use Acme\Money\Money;

/**
 * 内存版仓储：演示项目不连数据库。
 */
final class InMemoryOrderRepository implements OrderRepositoryInterface
{
    use Loggable;

    /** @var array<string, Order> */
    private array $orders = [];

    public static function demo(): self
    {
        $repository = new self();
        $order = new Order('A-1001', OrderStatus::Pending);
        $order->addItem(new OrderItem('SKU-1', 2, Money::of(1990)));
        $order->addItem(new OrderItem('SKU-2', 1, Money::of(4990)));
        $repository->save($order);

        $paid = new Order('A-1002', OrderStatus::Paid);
        $paid->addItem(new OrderItem('SKU-3', 1, Money::of(9900)));
        $repository->save($paid);

        return $repository;
    }

    public function find(string $number): ?Order
    {
        return $this->orders[$number] ?? null;
    }

    /**
     * @return Order[]
     */
    public function all(): array
    {
        return array_values($this->orders);
    }

    public function save(Order $order): void
    {
        $this->orders[$order->number()] = $order;
        $this->log('order saved', ['number' => $order->number()]);
    }
}
