<?php

declare(strict_types=1);

namespace App\Service;

use App\Domain\Order;
use App\Domain\OrderStatus;
use App\Repository\OrderRepositoryInterface;
use App\Support\Loggable;

/**
 * 订单领域服务：控制器只跟它打交道。
 */
final class OrderService
{
    use Loggable;

    public function __construct(private readonly OrderRepositoryInterface $repository)
    {
    }

    /**
     * @return Order[]
     */
    public function all(): array
    {
        return $this->repository->all();
    }

    /**
     * @return Order[]
     */
    public function pending(): array
    {
        return array_values(array_filter(
            $this->repository->all(),
            static fn (Order $order): bool => $order->status() === OrderStatus::Pending,
        ));
    }

    public function find(string $number): Order
    {
        $order = $this->repository->find($number);
        if ($order === null) {
            throw new NotFoundException(sprintf('order %s not found', $number));
        }

        return $order;
    }

    public function pay(string $number): Order
    {
        $order = $this->find($number);
        $order->markPaid();
        $this->repository->save($order);
        $this->log('order paid', ['number' => $order->number()]);

        return $order;
    }

    public function cancel(string $number): Order
    {
        $order = $this->find($number);
        $order->cancel();
        $this->repository->save($order);

        return $order;
    }

    public function ship(string $number): Order
    {
        $order = $this->find($number);
        $order->ship();
        $this->repository->save($order);

        return $order;
    }

    public function revenue(): string
    {
        $total = \Acme\Money\Money::zero('CNY');
        foreach ($this->repository->all() as $order) {
            $total = $total->add($order->total());
        }

        return $total->format();
    }
}
