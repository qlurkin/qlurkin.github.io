import random

secret = random.randint(1, 100)
print("I am thinking of a number between 1 and 100.")
tries = 0
while True:
    guess = int(input("Your guess: "))
    tries += 1
    if guess < secret:
        print("Too small!")
    elif guess > secret:
        print("Too big!")
    else:
        print(f"Found it in {tries} tries!")
        break
