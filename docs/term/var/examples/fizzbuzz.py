#!/bin/python
# A classic exercise: print the numbers from 1 to 30, but "Fizz" instead of the
# multiples of 3, "Buzz" instead of the multiples of 5, and "FizzBuzz" for both.
for n in range(1, 31):
    if n % 15 == 0:
        print("FizzBuzz")
    elif n % 3 == 0:
        print("Fizz")
    elif n % 5 == 0:
        print("Buzz")
    else:
        print(n)
